// A private server is started by running this process's own entrypoint again, which is this file.
await import(process.argv.includes("--stdio") ? "./standalone-child" : "./standalone-resolve")
