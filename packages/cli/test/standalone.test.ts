import { Service } from "@opencode/client/effect/service"
import { expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"
import path from "node:path"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { Standalone } from "../src/services/standalone"
import { isolatedEnv } from "./fixture/environment"

test("standalone server exits when its owner is killed", async () => {
  // Windows can hold the server's files briefly after it exits; the fixture retries removal on EBUSY.
  await using root = await tmpdir("opencode-cli-standalone-")
  const owner = Bun.spawn([process.execPath, path.join(import.meta.dir, "fixture/standalone-owner.ts")], {
    cwd: path.join(import.meta.dir, ".."),
    env: isolatedEnv(root.path, { OPENCODE_SERVER_USERNAME: "custom" }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const line = await readLine(owner.stdout, "STANDALONE_READY ")
  const [, rawPID, url, status] = line?.split(" ") ?? []
  const pid = Number(rawPID)

  try {
    expect(pid).toBeGreaterThan(0)
    expect(url).toStartWith("http://127.0.0.1:")
    expect(status).toBe("200")
    expect(running(pid)).toBe(true)

    owner.kill("SIGKILL")
    await owner.exited

    expect(await waitForExit(pid)).toBe(true)
  } finally {
    owner.kill("SIGKILL")
    await owner.exited
    if (running(pid)) process.kill(pid, "SIGKILL")
  }
})

it.effect("reconnect keeps a standalone server that is still running", () =>
  Effect.gen(function* () {
    const starts = countStarts()
    const server = yield* Standalone.supervise(starts)

    expect(yield* server.reconnect()).toBe(server.endpoint)
    expect(yield* server.reconnect()).toBe(server.endpoint)
    expect(yield* respondingPID(server.endpoint)).toBe(server.endpoint.pid)
    expect(starts.count).toBe(1)
  }),
)

it.effect("reconnect replaces a standalone server that has exited", () =>
  Effect.gen(function* () {
    const starts = countStarts()
    const server = yield* Standalone.supervise(starts)
    yield* kill(server.endpoint)

    const reconnecting = yield* server.reconnect().pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("1 second")
    const next = yield* Fiber.join(reconnecting)

    expect(next.pid).not.toBe(server.endpoint.pid)
    expect(yield* respondingPID(next)).toBe(next.pid)
    expect(yield* server.reconnect()).toBe(next)
    expect(starts.count).toBe(2)
  }),
)

it.effect("restart starts one new standalone server", () =>
  Effect.gen(function* () {
    const starts = countStarts()
    const server = yield* Standalone.supervise(starts)

    // Restarting ends the event stream, so the TUI asks to reconnect while the new server is still starting.
    const [, next] = yield* Effect.all([server.restart(), server.reconnect()], { concurrency: "unbounded" })
    expect(running(server.endpoint.pid)).toBe(false)
    expect(yield* respondingPID(next)).toBe(next.pid)
    expect(starts.count).toBe(2)

    // The server exited by itself, and a restart is requested before the reconnect has replaced it.
    yield* kill(next)
    const reconnecting = yield* server.reconnect().pipe(Effect.forkChild({ startImmediately: true }))
    const restarting = yield* server.restart().pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("1 second")
    yield* Fiber.join(restarting)
    expect(yield* server.reconnect()).toBe(yield* Fiber.join(reconnecting))
    expect(starts.count).toBe(3)
  }),
)

it.effect("a standalone server that does not stay up is started less and less often", () =>
  Effect.gen(function* () {
    // An empty command fails to start at once.
    const starts = countStarts((count) => ([1, 7, 9].includes(count) ? child : []))
    const server = yield* Standalone.supervise(starts)
    const startsAfter = Effect.fnUntraced(function* (delay: number) {
      const before = starts.count
      const reconnecting = yield* server.reconnect().pipe(Effect.exit, Effect.forkChild({ startImmediately: true }))
      yield* TestClock.adjust(delay - 1)
      expect(starts.count).toBe(before)
      yield* TestClock.adjust(1)
      const exit = yield* Fiber.join(reconnecting)
      expect(starts.count).toBe(before + 1)
      return exit
    })

    yield* kill(server.endpoint)
    for (const delay of [1_000, 2_000, 4_000, 8_000, 10_000]) {
      expect(Exit.isFailure(yield* startsAfter(delay))).toBe(true)
    }

    // Once a server stays up, the next exit is replaced quickly again.
    const recovered = yield* yield* startsAfter(10_000)
    yield* TestClock.adjust("10 seconds")
    yield* kill(recovered)
    yield* startsAfter(1_000)

    // The same goes for a restart the user asked for.
    yield* server.restart()
    yield* kill(yield* server.reconnect())
    yield* startsAfter(1_000)
  }),
)

it.effect("a standalone server that is still starting ends when reconnecting is cancelled", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<number>()
    const listener = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            started.resolve(Number(await request.text()))
            return new Promise<never>(() => {})
          },
        }),
      ),
      (listener) => Effect.promise(() => listener.stop(true)),
    )
    // Reports its pid to this test, but never reports readiness.
    const starting = `await fetch("${listener.url}", { method: "POST", body: String(process.pid) })`
    const starts = countStarts((count) => (count === 2 ? [process.execPath, "-e", starting] : child))
    const server = yield* Standalone.supervise(starts)
    yield* kill(server.endpoint)

    const cancelled = yield* server.reconnect().pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("1 second")
    const pid = yield* Effect.promise(() => started.promise)
    expect(running(pid)).toBe(true)
    yield* Fiber.interrupt(cancelled)
    expect(running(pid)).toBe(false)

    const reconnecting = yield* server.reconnect().pipe(Effect.forkChild({ startImmediately: true }))
    yield* TestClock.adjust("2 seconds")
    const next = yield* Fiber.join(reconnecting)
    expect(yield* respondingPID(next)).toBe(next.pid)
    expect(starts.count).toBe(3)
  }),
)

const child = [process.execPath, path.join(import.meta.dir, "fixture/standalone-child.ts")]

// `command` is read once for every start, so counting the reads sees a start before its process does anything.
function countStarts(command: (count: number) => ReadonlyArray<string> = () => child) {
  return {
    count: 0,
    get command() {
      return command(++this.count)
    },
  }
}

function kill(endpoint: Effect.Success<ReturnType<typeof Standalone.start>>) {
  return Effect.sync(() => process.kill(endpoint.pid, "SIGKILL")).pipe(Effect.andThen(Effect.exit(endpoint.exited)))
}

function respondingPID(endpoint: Effect.Success<ReturnType<typeof Standalone.start>>) {
  return Effect.promise(async () => {
    const body = await (await fetch(endpoint.url, { headers: Service.headers(endpoint) })).json()
    return body.pid
  })
}

async function readLine(stream: ReadableStream<Uint8Array>, prefix: string) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  const chunks: string[] = []
  while (true) {
    const result = await reader.read()
    if (result.done) break
    chunks.push(decoder.decode(result.value, { stream: true }))
    const output = chunks.join("")
    const line = output.split("\n").find((line) => line.startsWith(prefix))
    if (line) {
      reader.releaseLock()
      return line
    }
  }
  reader.releaseLock()
  return (chunks.join("") + decoder.decode()).split("\n").find((line) => line.startsWith(prefix))
}

// The server is the owner's child, not this process's, so there is no exit event to await: check again after each
// event-loop turn. A server that never exits hangs until the test timeout.
async function waitForExit(pid: number) {
  while (running(pid)) await new Promise((resolve) => setImmediate(resolve))
  return true
}

function running(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
