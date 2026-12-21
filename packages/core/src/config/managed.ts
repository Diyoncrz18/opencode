export * as ConfigManaged from "./managed.js"

import { Config } from "@opencode/schema/config"

/** Settings from managed configuration: the system config directory, MDM preferences, or the Windows registry. */
export class Document extends Config.Document.extend<Document>("Config.ManagedDocument")({}) {}

/** The system config directory, so files found in it, such as Markdown agents, stay managed. */
export class Directory extends Config.Directory.extend<Directory>("Config.ManagedDirectory")({}) {}
