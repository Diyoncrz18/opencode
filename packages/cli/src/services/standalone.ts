import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Clock, Deferred, Effect, Exit, Schedule, Schema, Scope, Semaphore, Stream } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { randomBytes } from "node:crypto"
import { selfCommand } from "../util/process"

const Ready = Schema.Struct({ url: Schema.String })
const decodeReady = Schema.decodeUnknownPromise(Schema.fromJsonString(Ready))

type Options = {
  readonly command?: ReadonlyArray<string>
}

const startupDirectory = process.cwd()

// A server that keeps exiting is started again after 1, 2, 4 and 8 seconds, then every 10.
const restartDelayLimit = 10_000
const restartDelay = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced(restartDelayLimit)])

function command(password: string, options: Options) {
  const [executable, ...args] = options.command ?? [...selfCommand(), "serve"]
  if (!executable) throw new Error("Failed to resolve standalone server command")
  return ChildProcess.make(executable, [...args, "--stdio", "--port", "0"], {
    cwd: startupDirectory,
    // Explicit entry wins over anything inherited, so a user-exported
    // OPENCODE_PASSWORD cannot shadow the child's lease credential.
    env: { OPENCODE_PASSWORD: password },
    extendEnv: true,
    // The server treats EOF on this pipe as the end of its ownership lease.
    // The OS closes it even when the TUI is killed before Effect finalizers run.
    stdin: "pipe",
    stderr: process.env.OPENCODE_PRINT_LOGS === "1" ? "inherit" : "ignore",
    killSignal: "SIGTERM",
    forceKillAfter: "3 seconds",
  })
}

const makeEndpoint = Effect.fn("cli.standalone.endpoint")(
  function* (options: Options) {
    const password = randomBytes(32).toString("base64url")
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const proc = yield* spawner.spawn(command(password, options))
    const readyLine = yield* Deferred.make<string, Error>()
    // Keep draining stdout after readiness so later server writes cannot hit EPIPE.
    yield* proc.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => Deferred.succeed(readyLine, line)),
      Effect.ensuring(Deferred.fail(readyLine, new Error("Standalone server exited before reporting readiness"))),
      Effect.forkScoped,
    )
    const output = yield* Deferred.await(readyLine)
    const ready = yield* Effect.tryPromise(() => decodeReady(output))
    return {
      url: ready.url,
      auth: { type: "basic" as const, username: "opencode", password },
      pid: proc.pid,
      running: proc.isRunning,
      exited: proc.exitCode,
    }
  },
  Effect.provide(LayerNode.compile(CrossSpawnSpawner.node)),
)

export function start(options: Options = {}) {
  return makeEndpoint(options)
}

/** Starts a private server for the caller's scope that can be replaced while the caller keeps running. */
export const supervise = Effect.fn("cli.standalone.supervise")(function* (options: Options = {}) {
  const owner = yield* Effect.scope
  const lock = yield* Semaphore.make(1)
  let step = yield* Schedule.toStep(restartDelay)
  let startedAt = 0
  const launch = Effect.gen(function* () {
    startedAt = yield* Clock.currentTimeMillis
    const scope = yield* Scope.fork(owner)
    const endpoint = yield* start(options).pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    )
    return { scope, endpoint }
  })
  let current = yield* launch
  // Both servers would use the same database, so the old one ends before the new one starts.
  const replace = Effect.gen(function* () {
    yield* Scope.close(current.scope, Exit.void)
    current = yield* launch
  })
  return {
    endpoint: current.endpoint,
    /** Clients call this whenever their event stream ends, which also happens while the server is healthy. */
    reconnect: () =>
      lock.withPermits(1)(
        Effect.gen(function* () {
          if (yield* current.endpoint.running) return current.endpoint
          const now = yield* Clock.currentTimeMillis
          if (now - startedAt >= restartDelayLimit) step = yield* Schedule.toStep(restartDelay)
          const [, delay] = yield* step(now, undefined).pipe(Effect.orDie)
          yield* Effect.sleep(delay)
          yield* replace
          return current.endpoint
        }),
      ),
    restart: () =>
      Effect.suspend(() => {
        const target = current
        return lock.withPermits(1)(
          Effect.gen(function* () {
            // A reconnect that held the lock may have replaced the server already.
            if (current !== target) return
            step = yield* Schedule.toStep(restartDelay)
            yield* replace
          }),
        )
      }),
  }
})

export * as Standalone from "./standalone"
