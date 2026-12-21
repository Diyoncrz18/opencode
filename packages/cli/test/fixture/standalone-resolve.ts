import { NodeFileSystem } from "@effect/platform-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { ServerConnection } from "../../src/services/server-connection"
import { ServiceConfig } from "../../src/services/service-config"

await Effect.gen(function* () {
  const flag = yield* ServerConnection.resolve({ standalone: true })
  const fallback = yield* ServerConnection.resolve({ autostart: false })
  yield* ServiceConfig.set("disabled", "true")
  const disabled = yield* ServerConnection.resolve()
  console.log(
    JSON.stringify(
      [flag, fallback, disabled].map((resolved: ServerConnection.Resolved) => ({
        standalone: resolved.standalone,
        reconnect: resolved.service?.reconnect !== undefined,
        restart: resolved.service?.restart !== undefined,
      })),
    ),
  )
}).pipe(
  Effect.scoped,
  Effect.provide(LayerNode.compile(Global.node)),
  Effect.provide(NodeFileSystem.layer),
  Effect.runPromise,
)
