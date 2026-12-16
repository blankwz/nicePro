import type { FileStorage, SqlProvider } from "@nicepro/core";
import { StandardHttpConnector } from "@nicepro/connector-http";
import {
  ApplicationKernel,
  type OperationSpec,
  type RouteSpec,
  type SqlDialectFamily,
} from "@nicepro/query";
import { HAMSTERNEST_ALL_TABLES, HAMSTERNEST_DDL, HAMSTERNEST_ENTITIES } from "./schema.js";
import {
  aiConfigHandler,
  aiStatusHandler,
  createItemHandler,
  feedJsonHandler,
  feedXmlHandler,
  graphHandler,
  healthCheckHandler,
  inboxDeleteManyHandler,
  inboxFileHandler,
  inboxToTaskHandler,
  itemAnnotationsCreateHandler,
  itemAnnotationsListHandler,
  itemSnapshotGetHandler,
  itemSnapshotSaveHandler,
  itemsBulkDeleteHandler,
  itemsPurgeManyHandler,
  linkSuggestHandler,
  prefsGetHandler,
  prefsPutHandler,
  randomItemHandler,
  searchHandler,
  tasksClearDoneHandler,
  trashZonePurgeHandler,
  trashZonesListHandler,
  trashZonesPurgeManyHandler,
  triageHandler,
  whoamiHandler,
} from "./handlers-core.js";
import {
  backupRunHandler,
  backupStatusHandler,
  createLoginHandler,
  exportSnapshotHandler,
  fileDownloadHandler,
  importUrlsHandler,
  inboxAttachmentUploadHandler,
  itemReaderGetHandler,
  itemReaderRefreshHandler,
  itemUploadHandler,
  tokensCreateHandler,
  tokensDeleteHandler,
  tokensListHandler,
  verifyStoredApiToken,
  webhookEventsListHandler,
  webhookTestHandler,
  type LoginVerifier,
} from "./handlers-platform.js";

export { HAMSTERNEST_ALL_TABLES, HAMSTERNEST_DDL, HAMSTERNEST_ENTITIES, verifyStoredApiToken };
export type { LoginVerifier };

export const HAMSTERNEST_OPERATIONS: Readonly<Record<string, OperationSpec>> = {
  // Items
  "item.list": { id: "item.list", template: "generic.list", entity: "items", scopesAny: ["read", "write"], listEnvelope: "items" },
  "item.get": { id: "item.get", template: "generic.get", entity: "items", scopesAny: ["read", "write"], envelope: "item" },
  "item.create": { id: "item.create", handler: "hamsternest.createItem", scopesAny: ["write"], requires: ["jsonRead"] },
  "item.patch": { id: "item.patch", template: "generic.patch", entity: "items", scopesAny: ["write"], requires: ["compareAndSwap"], envelope: "item" },
  "item.delete": { id: "item.delete", template: "generic.delete", entity: "items", scopesAny: ["write"] },
  "item.restore": { id: "item.restore", template: "generic.restore", entity: "items", scopesAny: ["write"] },
  "item.bulkDelete": { id: "item.bulkDelete", handler: "hamsternest.itemsBulkDelete", scopesAny: ["write"], requires: ["atomicBatch"] },
  "item.purgeMany": { id: "item.purgeMany", handler: "hamsternest.itemsPurgeMany", scopesAny: ["write"], requires: ["atomicBatch"] },
  "item.upload": { id: "item.upload", handler: "hamsternest.itemUpload", scopesAny: ["write"] },
  "item.annotations.list": { id: "item.annotations.list", handler: "hamsternest.itemAnnotationsList", scopesAny: ["read", "write"] },
  "item.annotations.create": { id: "item.annotations.create", handler: "hamsternest.itemAnnotationsCreate", scopesAny: ["write"] },
  "item.snapshot.get": { id: "item.snapshot.get", handler: "hamsternest.itemSnapshotGet", scopesAny: ["read", "write"] },
  "item.snapshot.save": { id: "item.snapshot.save", handler: "hamsternest.itemSnapshotSave", scopesAny: ["write"] },
  "item.reader.get": { id: "item.reader.get", handler: "hamsternest.itemReaderGet", scopesAny: ["read", "write"] },
  "item.reader.refresh": { id: "item.reader.refresh", handler: "hamsternest.itemReaderRefresh", scopesAny: ["write"] },

  // Inbox
  "inbox.list": { id: "inbox.list", template: "generic.list", entity: "inbox", scopesAny: ["read", "write"], listEnvelope: "inbox" },
  "inbox.create": { id: "inbox.create", template: "generic.create", entity: "inbox", scopesAny: ["write"], envelope: "item" },
  "inbox.patch": { id: "inbox.patch", template: "generic.patch", entity: "inbox", scopesAny: ["write"], envelope: "item" },
  "inbox.delete": { id: "inbox.delete", template: "generic.delete", entity: "inbox", scopesAny: ["write"] },
  "inbox.restore": { id: "inbox.restore", template: "generic.restore", entity: "inbox", scopesAny: ["write"] },
  "inbox.deleteMany": { id: "inbox.deleteMany", handler: "hamsternest.inboxDeleteMany", scopesAny: ["write"], requires: ["atomicBatch"] },
  "inbox.triage": { id: "inbox.triage", handler: "hamsternest.triage", scopesAny: ["write"], requires: ["atomicBatch"] },
  "inbox.file": { id: "inbox.file", handler: "hamsternest.inboxFile", scopesAny: ["write"], requires: ["atomicBatch"] },
  "inbox.toTask": { id: "inbox.toTask", handler: "hamsternest.inboxToTask", scopesAny: ["write"], requires: ["atomicBatch"] },
  "inbox.attachments.upload": { id: "inbox.attachments.upload", handler: "hamsternest.inboxAttachmentUpload", scopesAny: ["write"] },

  // Tasks
  "task.list": { id: "task.list", template: "generic.list", entity: "tasks", scopesAny: ["read", "write"], listEnvelope: "tasks" },
  "task.create": { id: "task.create", template: "generic.create", entity: "tasks", scopesAny: ["write"], envelope: "task" },
  "task.patch": { id: "task.patch", template: "generic.patch", entity: "tasks", scopesAny: ["write"], envelope: "task" },
  "task.delete": { id: "task.delete", template: "generic.delete", entity: "tasks", scopesAny: ["write"] },
  "task.restore": { id: "task.restore", template: "generic.restore", entity: "tasks", scopesAny: ["write"] },
  "task.clearDone": { id: "task.clearDone", handler: "hamsternest.tasksClearDone", scopesAny: ["write"] },

  // Annotations
  "annotation.list": { id: "annotation.list", template: "generic.list", entity: "annotations", scopesAny: ["read", "write"], listEnvelope: "annotations" },
  "annotation.create": { id: "annotation.create", template: "generic.create", entity: "annotations", scopesAny: ["write"], envelope: "annotation" },
  "annotation.patch": { id: "annotation.patch", template: "generic.patch", entity: "annotations", scopesAny: ["write"], envelope: "annotation" },
  "annotation.delete": { id: "annotation.delete", template: "generic.delete", entity: "annotations", scopesAny: ["write"] },

  // Clipboard
  "clipboard.list": { id: "clipboard.list", template: "generic.list", entity: "clipboard", scopesAny: ["read", "write"], listEnvelope: "clipboard" },
  "clipboard.create": { id: "clipboard.create", template: "generic.create", entity: "clipboard", scopesAny: ["write"], envelope: "entry" },
  "clipboard.delete": { id: "clipboard.delete", template: "generic.delete", entity: "clipboard", scopesAny: ["write"] },
  "clipboard.restore": { id: "clipboard.restore", template: "generic.restore", entity: "clipboard", scopesAny: ["write"] },

  // Feeds, Discovery & Trash
  "feed.json": { id: "feed.json", handler: "hamsternest.feedJson", scopesAny: ["read", "feed"] },
  "feed.xml": { id: "feed.xml", handler: "hamsternest.feedXml", scopesAny: ["read", "feed"] },
  "search.items": { id: "search.items", handler: "hamsternest.search", scopesAny: ["read", "write"] },
  "item.random": { id: "item.random", handler: "hamsternest.randomItem", scopesAny: ["read", "write"] },
  "graph.read": { id: "graph.read", handler: "hamsternest.graph", scopesAny: ["read", "write"] },
  "link.suggest": { id: "link.suggest", handler: "hamsternest.linkSuggest", scopesAny: ["read", "write"] },
  "trash.zones.list": { id: "trash.zones.list", handler: "hamsternest.trashZonesList", scopesAny: ["read", "write"] },
  "trash.zones.purge": { id: "trash.zones.purge", handler: "hamsternest.trashZonePurge", scopesAny: ["write"] },
  "trash.zones.purgeMany": { id: "trash.zones.purgeMany", handler: "hamsternest.trashZonesPurgeMany", scopesAny: ["write"], requires: ["atomicBatch"] },

  // Settings, AI, Health & Identity
  "prefs.get": { id: "prefs.get", handler: "hamsternest.prefsGet", scopesAny: ["read", "write"] },
  "prefs.put": { id: "prefs.put", handler: "hamsternest.prefsPut", scopesAny: ["write"] },
  "ai.config": { id: "ai.config", handler: "hamsternest.aiConfig", scopesAny: ["write", "admin"] },
  "ai.status": { id: "ai.status", handler: "hamsternest.aiStatus", scopesAny: ["read", "write"] },
  "health.check": { id: "health.check", handler: "hamsternest.healthCheck", scopesAny: ["read", "write", "admin"] },
  "auth.whoami": { id: "auth.whoami", handler: "hamsternest.whoami", scopesAny: ["read", "write", "feed", "admin"] },

  // Auth & Tokens
  "auth.login": { id: "auth.login", handler: "hamsternest.login", scopesAny: ["public", "read", "write", "admin"] },
  "tokens.list": { id: "tokens.list", handler: "hamsternest.tokensList", scopesAny: ["write", "admin"] },
  "tokens.create": { id: "tokens.create", handler: "hamsternest.tokensCreate", scopesAny: ["write", "admin"] },
  "tokens.delete": { id: "tokens.delete", handler: "hamsternest.tokensDelete", scopesAny: ["write", "admin"] },

  // Storage
  "files.get": { id: "files.get", handler: "hamsternest.fileDownload", scopesAny: ["read", "write"] },

  // Webhooks & Outbox
  "webhook.list": { id: "webhook.list", template: "generic.list", entity: "webhooks", scopesAny: ["write", "admin"], listEnvelope: "webhooks" },
  "webhook.create": { id: "webhook.create", template: "generic.create", entity: "webhooks", scopesAny: ["write", "admin"], envelope: "webhook" },
  "webhook.patch": { id: "webhook.patch", template: "generic.patch", entity: "webhooks", scopesAny: ["write", "admin"], envelope: "webhook" },
  "webhook.delete": { id: "webhook.delete", template: "generic.delete", entity: "webhooks", scopesAny: ["write", "admin"] },
  "webhook.events.list": { id: "webhook.events.list", handler: "hamsternest.webhookEventsList", scopesAny: ["write", "admin"] },
  "webhook.test": { id: "webhook.test", handler: "hamsternest.webhookTest", scopesAny: ["write", "admin"], requires: ["atomicBatch"] },

  // Backup / Export / Import Bridge
  "backup.status": { id: "backup.status", handler: "hamsternest.backupStatus", scopesAny: ["read", "write", "admin"] },
  "backup.run": { id: "backup.run", handler: "hamsternest.backupRun", scopesAny: ["write", "admin"] },
  "data.export": { id: "data.export", handler: "hamsternest.exportSnapshot", scopesAny: ["read", "write", "admin"] },
  "data.importUrls": { id: "data.importUrls", handler: "hamsternest.importUrls", scopesAny: ["write", "admin"] },
};

/**
 * Full 66-route cloud-compat baseline + convenience routes.
 * Static subpaths (e.g. /api/items/bulk-delete) are registered before parameterized :id routes.
 */
export const HAMSTERNEST_ROUTES: readonly RouteSpec[] = [
  // Auth & Identity
  { method: "POST", path: "/api/login", operation: "auth.login", public: true },
  { method: "GET", path: "/api/whoami", operation: "auth.whoami" },
  { method: "GET", path: "/api/tokens", operation: "tokens.list" },
  { method: "POST", path: "/api/tokens", operation: "tokens.create" },
  { method: "DELETE", path: "/api/tokens/:id", operation: "tokens.delete" },

  // AI & Prefs & Health
  { method: "POST", path: "/api/ai/config", operation: "ai.config" },
  { method: "GET", path: "/api/ai/status", operation: "ai.status" },
  { method: "GET", path: "/api/prefs", operation: "prefs.get" },
  { method: "PUT", path: "/api/prefs", operation: "prefs.put" },
  { method: "POST", path: "/api/health/check", operation: "health.check" },

  // Items (static subpaths first)
  { method: "GET", path: "/api/items", operation: "item.list" },
  { method: "POST", path: "/api/items", operation: "item.create" },
  { method: "POST", path: "/api/items/bulk-delete", operation: "item.bulkDelete" },
  { method: "POST", path: "/api/items/purge-many", operation: "item.purgeMany" },
  { method: "POST", path: "/api/items/upload", operation: "item.upload" },
  { method: "GET", path: "/api/items/:id", operation: "item.get" },
  { method: "PATCH", path: "/api/items/:id", operation: "item.patch" },
  { method: "DELETE", path: "/api/items/:id", operation: "item.delete" },
  { method: "POST", path: "/api/items/:id/restore", operation: "item.restore" },
  { method: "GET", path: "/api/items/:id/annotations", operation: "item.annotations.list" },
  { method: "POST", path: "/api/items/:id/annotations", operation: "item.annotations.create" },
  { method: "GET", path: "/api/items/:id/snapshot", operation: "item.snapshot.get" },
  { method: "POST", path: "/api/items/:id/snapshot", operation: "item.snapshot.save" },
  { method: "GET", path: "/api/items/:id/reader", operation: "item.reader.get" },
  { method: "POST", path: "/api/items/:id/reader/refresh", operation: "item.reader.refresh" },

  // Inbox (static subpaths first)
  { method: "GET", path: "/api/inbox", operation: "inbox.list" },
  { method: "POST", path: "/api/inbox", operation: "inbox.create" },
  { method: "POST", path: "/api/inbox/delete-many", operation: "inbox.deleteMany" },
  { method: "PATCH", path: "/api/inbox/:id", operation: "inbox.patch" },
  { method: "DELETE", path: "/api/inbox/:id", operation: "inbox.delete" },
  { method: "POST", path: "/api/inbox/:id/restore", operation: "inbox.restore" },
  { method: "POST", path: "/api/inbox/:id/triage", operation: "inbox.triage" },
  { method: "POST", path: "/api/inbox/:id/file", operation: "inbox.file" },
  { method: "POST", path: "/api/inbox/:id/to-task", operation: "inbox.toTask" },
  { method: "POST", path: "/api/inbox/:id/attachments", operation: "inbox.attachments.upload" },

  // Tasks (static subpaths first)
  { method: "GET", path: "/api/tasks", operation: "task.list" },
  { method: "POST", path: "/api/tasks", operation: "task.create" },
  { method: "POST", path: "/api/tasks/clear-done", operation: "task.clearDone" },
  { method: "PATCH", path: "/api/tasks/:id", operation: "task.patch" },
  { method: "DELETE", path: "/api/tasks/:id", operation: "task.delete" },
  { method: "POST", path: "/api/tasks/:id/restore", operation: "task.restore" },

  // Annotations
  { method: "GET", path: "/api/annotations", operation: "annotation.list" },
  { method: "POST", path: "/api/annotations", operation: "annotation.create" },
  { method: "PATCH", path: "/api/annotations/:id", operation: "annotation.patch" },
  { method: "DELETE", path: "/api/annotations/:id", operation: "annotation.delete" },

  // Clipboard
  { method: "GET", path: "/api/clipboard", operation: "clipboard.list" },
  { method: "POST", path: "/api/clipboard", operation: "clipboard.create" },
  { method: "DELETE", path: "/api/clipboard/:id", operation: "clipboard.delete" },
  { method: "POST", path: "/api/clipboard/:id/restore", operation: "clipboard.restore" },

  // Discovery, Feeds & Files
  { method: "GET", path: "/api/feed.json", operation: "feed.json" },
  { method: "GET", path: "/api/feed.xml", operation: "feed.xml" },
  { method: "GET", path: "/api/search", operation: "search.items" },
  { method: "GET", path: "/api/random", operation: "item.random" },
  { method: "GET", path: "/api/graph", operation: "graph.read" },
  { method: "GET", path: "/api/link-suggest", operation: "link.suggest" },
  { method: "GET", path: "/api/files/:name", operation: "files.get" },

  // Trash zones
  { method: "GET", path: "/api/trash/zones", operation: "trash.zones.list" },
  { method: "POST", path: "/api/trash/zones/purge", operation: "trash.zones.purge" },
  { method: "POST", path: "/api/trash/zones/purge-many", operation: "trash.zones.purgeMany" },

  // Webhooks
  { method: "GET", path: "/api/webhooks", operation: "webhook.list" },
  { method: "POST", path: "/api/webhooks", operation: "webhook.create" },
  { method: "PATCH", path: "/api/webhooks/:id", operation: "webhook.patch" },
  { method: "DELETE", path: "/api/webhooks/:id", operation: "webhook.delete" },
  { method: "GET", path: "/api/webhooks/:id/events", operation: "webhook.events.list" },
  { method: "POST", path: "/api/webhooks/:id/test", operation: "webhook.test" },

  // Backup / Export / Import
  { method: "GET", path: "/api/backup", operation: "backup.status" },
  { method: "POST", path: "/api/backup/run", operation: "backup.run" },
  { method: "GET", path: "/api/export", operation: "data.export" },
  { method: "POST", path: "/api/import/urls", operation: "data.importUrls" },
];

export async function initializeHamsterNestSchema(
  provider: SqlProvider,
  dialect: SqlDialectFamily,
): Promise<void> {
  const ctx = {
    appId: "hamsternest",
    profileId: "schema-init",
    profileRevision: "rev-0",
    requestId: "schema-init",
    principal: { id: "system", scopes: ["admin"] },
    signal: new AbortController().signal,
  };
  for (const ddl of HAMSTERNEST_DDL[dialect]) {
    await provider.execute({ sql: ddl, params: [], operationId: "schema.init", readOnly: false }, ctx);
  }
}

export function createHamsterNestKernel(options: {
  readonly sqlProvider: SqlProvider;
  readonly profileId: string;
  readonly profileRevision: string;
  readonly fileStorage?: FileStorage;
  readonly verifyLogin?: LoginVerifier;
}): ApplicationKernel {
  return new ApplicationKernel({
    appId: "hamsternest",
    profileId: options.profileId,
    profileRevision: options.profileRevision,
    entities: HAMSTERNEST_ENTITIES,
    operations: HAMSTERNEST_OPERATIONS,
    routes: HAMSTERNEST_ROUTES,
    sqlProvider: options.sqlProvider,
    ...(options.fileStorage ? { fileStorage: options.fileStorage } : {}),
    plugins: {
      "hamsternest.createItem": createItemHandler,
      "hamsternest.triage": triageHandler,
      "hamsternest.inboxFile": inboxFileHandler,
      "hamsternest.inboxToTask": inboxToTaskHandler,
      "hamsternest.itemsBulkDelete": itemsBulkDeleteHandler,
      "hamsternest.itemsPurgeMany": itemsPurgeManyHandler,
      "hamsternest.inboxDeleteMany": inboxDeleteManyHandler,
      "hamsternest.tasksClearDone": tasksClearDoneHandler,
      "hamsternest.itemAnnotationsList": itemAnnotationsListHandler,
      "hamsternest.itemAnnotationsCreate": itemAnnotationsCreateHandler,
      "hamsternest.itemSnapshotGet": itemSnapshotGetHandler,
      "hamsternest.itemSnapshotSave": itemSnapshotSaveHandler,
      "hamsternest.feedJson": feedJsonHandler,
      "hamsternest.feedXml": feedXmlHandler,
      "hamsternest.search": searchHandler,
      "hamsternest.randomItem": randomItemHandler,
      "hamsternest.graph": graphHandler,
      "hamsternest.linkSuggest": linkSuggestHandler,
      "hamsternest.trashZonesList": trashZonesListHandler,
      "hamsternest.trashZonePurge": trashZonePurgeHandler,
      "hamsternest.trashZonesPurgeMany": trashZonesPurgeManyHandler,
      "hamsternest.prefsGet": prefsGetHandler,
      "hamsternest.prefsPut": prefsPutHandler,
      "hamsternest.aiConfig": aiConfigHandler,
      "hamsternest.aiStatus": aiStatusHandler,
      "hamsternest.healthCheck": healthCheckHandler,
      "hamsternest.whoami": whoamiHandler,
      "hamsternest.login": createLoginHandler(options.verifyLogin),
      "hamsternest.tokensList": tokensListHandler,
      "hamsternest.tokensCreate": tokensCreateHandler,
      "hamsternest.tokensDelete": tokensDeleteHandler,
      "hamsternest.itemUpload": itemUploadHandler,
      "hamsternest.inboxAttachmentUpload": inboxAttachmentUploadHandler,
      "hamsternest.fileDownload": fileDownloadHandler,
      "hamsternest.itemReaderGet": itemReaderGetHandler,
      "hamsternest.itemReaderRefresh": itemReaderRefreshHandler,
      "hamsternest.webhookEventsList": webhookEventsListHandler,
      "hamsternest.webhookTest": webhookTestHandler,
      "hamsternest.backupStatus": backupStatusHandler,
      "hamsternest.backupRun": backupRunHandler,
      "hamsternest.exportSnapshot": exportSnapshotHandler,
      "hamsternest.importUrls": importUrlsHandler,
    },
  });
}

export function createHamsterNestHttpConnector(options: {
  readonly baseUrl: string;
  readonly token: string;
  readonly allowedHosts: readonly string[];
}): StandardHttpConnector {
  return new StandardHttpConnector({
    connectorId: "hamster-legacy-http",
    baseUrl: options.baseUrl,
    allowedHosts: options.allowedHosts,
    auth: { type: "bearer", token: options.token },
    capabilities: {
      atomicBatch: "unsupported",
      snapshotExport: "unsupported",
      compareAndSwap: "unverified",
    },
    operations: {
      "item.list": { method: "GET", path: "/api/items", readOnly: true, responsePointer: "/items" },
      "item.create": {
        method: "POST",
        path: "/api/items",
        bodyFields: [
          "type",
          "title",
          "content",
          "tags",
          "note",
          "starred",
          "force",
          "source",
          "source_url",
          "source_person",
          "published_at",
          "meta",
        ],
        responsePointer: "/item",
        errors: {
          "409": { category: "CONFLICT", keepFields: ["duplicate_of", "title"] },
          "401": { category: "UNAUTHORIZED" },
          "403": { category: "UNAUTHORIZED", reason: "insufficient-scope" },
        },
      },
      "item.patch": {
        method: "PATCH",
        path: "/api/items/{item_id}",
        pathParams: { item_id: "/input/id" },
        headers: { "If-Match": "/input/expectedVersion" },
        bodyPointer: "/input/patch",
        responsePointer: "/item",
        errors: {
          "409": { category: "CONFLICT", keepFields: ["detail", "current"] },
          "404": { category: "NOT_FOUND" },
        },
      },
    },
  });
}

export const appManifest = {
  appId: "hamsternest" as const,
  schemaVersion: 1,
  entities: HAMSTERNEST_ENTITIES,
  entityOrder: ["items", "inbox", "tasks", "annotations", "clipboard", "webhooks"] as readonly string[],
  routes: HAMSTERNEST_ROUTES,
  initializeSchema: initializeHamsterNestSchema,
  createKernel: createHamsterNestKernel,
};
