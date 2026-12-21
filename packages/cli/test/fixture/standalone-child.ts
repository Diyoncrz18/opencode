// Stands in for `serve --stdio`: reports its address, accepts only its own password, and ends with its owner's pipe.
const authorization = "Basic " + Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64")
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (request) =>
    request.headers.get("authorization") === authorization
      ? Response.json({ pid: process.pid })
      : new Response(null, { status: 401 }),
})
console.log(JSON.stringify({ url: server.url.origin }))
process.stdin.on("end", () => process.exit(0)).resume()
