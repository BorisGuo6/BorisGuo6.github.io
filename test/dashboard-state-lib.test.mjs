import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  dashboardHash,
  dashboardTaskComments,
  isNoisyHarnessComment,
  loadDashboardState,
  normalizeCommentKind,
  statePathToFile,
} from "../scripts/dashboard-state-lib.mjs";
import {
  buildSyncPlan,
  eventHash,
} from "../scripts/dashboard-sync-plan.mjs";
import {
  appendLocalTaskComment,
  applyTaskStatus,
  createLocalTask,
  deleteLocalTaskComment,
  makeTask,
  makeTaskComment,
  makeTaskId,
  updateLocalTaskStatus,
  validateTaskPriority,
} from "../scripts/dashboard-task-store.mjs";
import {
  appendSnapshotAuditEvent,
  applySnapshotProjectDelete,
  applySnapshotProjectTableRowUpdate,
  applySnapshotTaskComment,
  applySnapshotTaskCommentDelete,
  applySnapshotTaskCreate,
  applySnapshotTaskStatus,
  applySnapshotTaskUpdate,
  dashboardStateToSnapshot,
  dashboardStateUpdatedAt,
  normalizeDashboardSnapshot,
  serializeDashboardSnapshot,
  toDashboardStateResponse,
  validateDashboardSnapshot,
} from "../scripts/dashboard-state-snapshot.mjs";
import {
  dashboardCanWrite,
  createDashboardSession,
  dashboardProvidedWriteToken,
  dashboardSessionAuth,
  dashboardTokenFingerprint,
  dashboardViewerForWriteToken,
  dashboardWriteTokenIsAllowed,
  dashboardWriteAuth,
  dashboardErrorResponse,
  getDashboardHealth,
  makeDashboardAuditEvent,
} from "../scripts/dashboard-vercel-api.mjs";
import {
  blobEtagsMatch,
  isBlobPreconditionFailedError,
  loadVercelDashboardSnapshot,
  readVercelBlobSnapshot,
  vercelBlobReadUrl,
  writeVercelBlobSnapshot,
} from "../scripts/dashboard-vercel-store.mjs";

assert.equal(normalizeCommentKind("host_verified"), "verification");
assert.equal(normalizeCommentKind("route"), "comment");
assert.equal(normalizeCommentKind(""), "comment");
assert.match(statePathToFile("dashboard/state/tasks.json"), /dashboard\/state\/tasks\.json$/);
assert.throws(
  () => statePathToFile("../package.json"),
  /outside dashboard\/state/,
  "state paths must not escape the dashboard state directory",
);
assert.throws(
  () => statePathToFile("/etc/passwd"),
  /outside dashboard\/state/,
  "absolute state paths must be rejected",
);

assert.equal(isNoisyHarnessComment({
  kind: "conductor_note",
  body: "本机主控已向远端 session 发送继续指令",
}), true);
assert.equal(isNoisyHarnessComment({
  kind: "result",
  body: "VBench summary is ready",
}), false);

const comments = dashboardTaskComments({
  task_id: "task_demo",
  result: "final result",
  updated_at: "2026-05-25T00:00:00Z",
  comments: [
    { comment_id: "noise", kind: "conductor_note", body: "本机主控已向远端 session ping" },
    { comment_id: "keep", kind: "host_verified", author: "Host", body: "verified" },
  ],
});
assert.deepEqual(comments.map((comment) => comment.comment_id), ["task_demo_result", "keep"]);
assert.equal(comments[1].kind, "verification");

const state = await loadDashboardState();
assert.ok(state.portfolio.portfolio_id);
assert.ok(state.projects.length > 0);
assert.ok(state.tasks.length > 0);
assert.match(await dashboardHash(state), /^[a-f0-9]{64}$/);

const bundledSnapshot = dashboardStateToSnapshot(state, {
  now: new Date("2026-06-18T00:00:00.000Z"),
});
assert.equal(
  bundledSnapshot.updated_at,
  dashboardStateUpdatedAt(state),
  "bundled snapshots must use the latest data timestamp instead of the deployment build time",
);
assert.doesNotThrow(
  () => validateDashboardSnapshot(bundledSnapshot),
  "the bundled dashboard state must satisfy the persisted snapshot invariants",
);
const invalidSnapshotBase = {
  schema_version: "dashboard-state.v1",
  portfolio: {
    portfolio_id: "invalid-test",
    projects: [{ project_id: "project_one" }],
  },
  projects: [{ project_id: "project_one", task_ids: ["task_one"] }],
  taskDoc: {
    tasks: [{
      task_id: "task_one",
      project_id: "project_one",
      title: "Task one",
      status: "todo",
      priority: "medium",
      comments: [{ comment_id: "comment_one", task_id: "task_one", body: "ok" }],
    }],
  },
};
assert.throws(
  () => validateDashboardSnapshot({
    ...invalidSnapshotBase,
    taskDoc: {
      tasks: [
        ...invalidSnapshotBase.taskDoc.tasks,
        { ...invalidSnapshotBase.taskDoc.tasks[0] },
      ],
    },
  }),
  /Duplicate task_id: task_one/,
);
assert.throws(
  () => validateDashboardSnapshot({
    ...invalidSnapshotBase,
    taskDoc: {
      tasks: [{ ...invalidSnapshotBase.taskDoc.tasks[0], project_id: "missing_project" }],
    },
  }),
  /Task task_one references missing project_id missing_project/,
);
assert.throws(
  () => validateDashboardSnapshot({
    ...invalidSnapshotBase,
    taskDoc: {
      tasks: [{ ...invalidSnapshotBase.taskDoc.tasks[0], status: "almost_done" }],
    },
  }),
  /Task task_one has invalid status almost_done/,
);
assert.throws(
  () => validateDashboardSnapshot({
    ...invalidSnapshotBase,
    taskDoc: {
      tasks: [{
        ...invalidSnapshotBase.taskDoc.tasks[0],
        comments: [{ comment_id: "comment_one", task_id: "another_task", body: "wrong" }],
      }],
    },
  }),
  /Comment comment_one belongs to another_task, not task_one/,
);
assert.throws(
  () => validateDashboardSnapshot({
    ...invalidSnapshotBase,
    projects: [{ project_id: "project_one", task_ids: ["missing_task"] }],
  }),
  /Project project_one references missing task_id missing_task/,
);
const bundledResponse = toDashboardStateResponse(bundledSnapshot);
assert.equal(bundledResponse.ok, true);
assert.equal(bundledResponse.portfolio.portfolio_id, state.portfolio.portfolio_id);
assert.equal(bundledResponse.projects.length, state.projects.length);
assert.equal(bundledResponse.taskDoc.tasks.length, state.tasks.length);
assert.equal(
  Object.prototype.hasOwnProperty.call(bundledResponse, "audit_log"),
  false,
  "normal dashboard state responses should not expose the write audit log",
);
assert.deepEqual(
  normalizeDashboardSnapshot({ data: bundledResponse }).taskDoc.tasks.length,
  state.tasks.length,
);
const auditEvent = makeDashboardAuditEvent({
  request: {
    method: "POST",
    url: "https://jingxiangguo.com/api/dashboard/task-status",
    headers: { "user-agent": "dashboard-test-agent" },
  },
  auth: { viewer: "Ziyang Meng" },
  token: "secret-dashboard-token",
  action: "task-status",
  payload: { task_id: "task_demo", status: "done" },
  now: new Date("2026-06-18T00:30:00.000Z"),
});
assert.equal(auditEvent.viewer, "Ziyang Meng");
assert.equal(auditEvent.action, "task-status");
assert.match(auditEvent.token_fingerprint, /^sha256:[a-f0-9]{16}$/);
assert.equal(JSON.stringify(auditEvent).includes("secret-dashboard-token"), false);
const auditedSnapshot = appendSnapshotAuditEvent(bundledSnapshot, auditEvent, { limit: 2 });
assert.equal(auditedSnapshot.audit_log.length, 1);
const serializedAuditSnapshot = normalizeDashboardSnapshot(JSON.parse(serializeDashboardSnapshot(auditedSnapshot)));
assert.equal(serializedAuditSnapshot.audit_log[0].audit_id, auditEvent.audit_id);
assert.equal(
  toDashboardStateResponse(serializedAuditSnapshot).audit_log,
  undefined,
  "audit_log should survive snapshot storage without leaking through public state",
);
const patchedSnapshot = applySnapshotTaskUpdate(bundledSnapshot, state.tasks[0].task_id, {
  title: "Updated dashboard task title",
  description: "Updated dashboard task description",
  priority: "high",
}, {
  now: new Date("2026-06-18T01:00:00.000Z"),
  source: "test",
});
assert.deepEqual(patchedSnapshot.update.changed_fields, ["title", "description", "priority"]);
assert.equal(patchedSnapshot.task.title, "Updated dashboard task title");
assert.equal(patchedSnapshot.task.description, "Updated dashboard task description");
assert.equal(patchedSnapshot.task.priority, "high");
assert.equal(patchedSnapshot.snapshot.taskDoc.updated_at, "2026-06-18T01:00:00.000Z");
const movableTask = bundledSnapshot.taskDoc.tasks[0];
const sourceProject = bundledSnapshot.projects.find(
  (project) => project.project_id === movableTask.project_id,
);
const targetProject = bundledSnapshot.projects.find(
  (project) => project.project_id !== movableTask.project_id,
);
assert.ok(sourceProject, "move test requires the source project");
assert.ok(targetProject, "move test requires a second project");
const moveSnapshot = applySnapshotTaskUpdate(bundledSnapshot, movableTask.task_id, {
  project_id: targetProject.project_id,
}, {
  now: new Date("2026-06-18T01:30:00.000Z"),
  source: "test",
});
assert.deepEqual(moveSnapshot.update.changed_fields, ["project_id"]);
assert.equal(moveSnapshot.task.project_id, targetProject.project_id);
assert.equal(
  moveSnapshot.snapshot.projects
    .find((project) => project.project_id === sourceProject.project_id)
    .task_ids.includes(movableTask.task_id),
  false,
);
assert.equal(
  moveSnapshot.snapshot.projects
    .find((project) => project.project_id === targetProject.project_id)
    .task_ids.includes(movableTask.task_id),
  true,
);
const projectDeleteBase = normalizeDashboardSnapshot({
  updated_at: "2026-06-18T00:00:00.000Z",
  portfolio: {
    portfolio_id: "project-delete-test",
    projects: [
      { project_id: "source-project" },
      { project_id: "target-project" },
    ],
  },
  projects: [
    {
      project_id: "source-project",
      task_ids: ["task-listed"],
    },
    {
      project_id: "target-project",
      task_ids: ["task-target", "task-listed"],
    },
  ],
  taskDoc: {
    updated_at: "2026-06-18T00:00:00.000Z",
    tasks: [
      {
        task_id: "task-listed",
        project_id: "source-project",
        title: "Listed source task",
        status: "done",
        priority: "medium",
      },
      {
        task_id: "task-unlisted",
        project_id: "source-project",
        title: "Unlisted source task",
        status: "done",
        priority: "medium",
      },
      {
        task_id: "task-target",
        project_id: "target-project",
        title: "Existing target task",
        status: "todo",
        priority: "high",
      },
    ],
  },
});
assert.throws(
  () => applySnapshotProjectDelete(projectDeleteBase, "source-project", {
    task_action: "delete",
    expected_task_ids: ["task-listed"],
  }),
  /Project task set changed: source-project/,
  "project deletion must fail closed when the live task set differs from the caller's expectation",
);
const deletedProjectSnapshot = applySnapshotProjectDelete(projectDeleteBase, "source-project", {
  task_action: "delete",
  expected_task_ids: ["task-unlisted", "task-listed"],
}, {
  now: new Date("2026-06-18T02:00:00.000Z"),
  source: "test",
});
assert.deepEqual(deletedProjectSnapshot.update.affected_task_ids, ["task-listed", "task-unlisted"]);
assert.deepEqual(
  deletedProjectSnapshot.snapshot.projects.map((project) => project.project_id),
  ["target-project"],
);
assert.deepEqual(
  deletedProjectSnapshot.snapshot.portfolio.projects.map((project) => project.project_id),
  ["target-project"],
);
assert.deepEqual(
  deletedProjectSnapshot.snapshot.taskDoc.tasks.map((task) => task.task_id),
  ["task-target"],
);
assert.deepEqual(deletedProjectSnapshot.snapshot.projects[0].task_ids, ["task-target"]);
const migratedProjectSnapshot = applySnapshotProjectDelete(projectDeleteBase, "source-project", {
  task_action: "migrate",
  target_project_id: "target-project",
  expected_task_ids: ["task-listed", "task-unlisted"],
}, {
  now: new Date("2026-06-18T03:00:00.000Z"),
  source: "test",
});
assert.deepEqual(
  migratedProjectSnapshot.snapshot.taskDoc.tasks.map((task) => task.project_id),
  ["target-project", "target-project", "target-project"],
);
assert.deepEqual(
  migratedProjectSnapshot.snapshot.projects[0].task_ids,
  ["task-target", "task-listed", "task-unlisted"],
);
assert.equal(migratedProjectSnapshot.snapshot.taskDoc.updated_at, "2026-06-18T03:00:00.000Z");
const projectTableSnapshot = normalizeDashboardSnapshot({
  portfolio: { portfolio_id: "test", projects: [] },
  projects: [{
    project_id: "general",
    updated_at: "2026-06-18T00:00:00.000Z",
    intro_table: {
      kind: "procurement_table",
	      rows: [{
	        row_id: "proc_test",
	        item: "Test item",
	        status: "Requested",
	        route: "Taobao",
	        notes: "",
	        updated_at: "2026-06-18T00:00:00.000Z",
	      }, {
	        row_id: "proc_pending",
	        item: "Pending item",
	        status: "",
	        route: "Taobao",
	        notes: "",
	        updated_at: "2026-06-18T01:00:00.000Z",
	      }, {
	        row_id: "proc_arrived",
	        item: "Arrived item",
	        status: "Done",
	        route: "Taobao",
	        notes: "",
	        updated_at: "2026-06-18T03:00:00.000Z",
	      }],
	    },
	  }],
  taskDoc: { tasks: [] },
});
const projectTableUpdate = applySnapshotProjectTableRowUpdate(projectTableSnapshot, {
  project_id: "general",
  table_kind: "procurement_table",
  row_id: "proc_test",
  patch: { status: "Shipped", notes: "Tracking ready" },
}, {
  now: new Date("2026-06-18T02:00:00.000Z"),
  source: "test",
});
assert.equal(projectTableUpdate.row.status, "Shipped");
assert.equal(projectTableUpdate.row.notes, "Tracking ready");
	assert.equal(projectTableUpdate.row.updated_at, "2026-06-18T02:00:00.000Z");
	assert.deepEqual(projectTableUpdate.update.changed_fields, ["status", "notes", "updated_at"]);
	assert.equal(projectTableUpdate.snapshot.projects[0].updated_at, "2026-06-18T02:00:00.000Z");
	assert.deepEqual(
	  projectTableUpdate.table.rows.map((row) => row.row_id),
	  ["proc_pending", "proc_test", "proc_arrived"],
	  "Procurement row updates should keep unpurchased rows above ordered and arrived rows",
	);
assert.throws(
  () => applySnapshotProjectTableRowUpdate(projectTableSnapshot, {
    project_id: "general",
    table_kind: "procurement_table",
    row_id: "proc_test",
    patch: { url: "javascript:alert(document.domain)" },
  }),
  /URL must use http or https/,
  "procurement row writes must reject executable URL schemes",
);
assert.equal(
  applySnapshotProjectTableRowUpdate(projectTableSnapshot, {
    project_id: "general",
    table_kind: "procurement_table",
    row_id: "proc_test",
    patch: { url: "https://example.com/item" },
  }).row.url,
  "https://example.com/item",
);
	assert.deepEqual(
	  dashboardWriteAuth({ headers: {} }, {}),
	  {
    ok: false,
    status: 503,
    error: "DASHBOARD_WRITE_TOKEN is not configured",
  },
);
assert.deepEqual(
  dashboardWriteAuth({ headers: { "x-dashboard-token": "wrong" } }, { DASHBOARD_WRITE_TOKEN: "right" }),
  {
    ok: false,
    status: 401,
    error: "Invalid dashboard write token",
  },
);
const adminDashboardAuth = dashboardWriteAuth(
  { headers: { authorization: "Bearer right" } },
  { DASHBOARD_WRITE_TOKEN: "right" },
);
assert.equal(adminDashboardAuth.ok, true);
assert.equal(adminDashboardAuth.viewer, "jingxiang");
assert.equal(adminDashboardAuth.role, "admin");
assert.equal(adminDashboardAuth.permissions.can_manage_access, true);
const mappedDashboardAuth = dashboardWriteAuth(
    { headers: { "x-dashboard-token": "mapped-token" } },
    { DASHBOARD_WRITE_TOKEN_USERS: JSON.stringify({ "mapped-token": "jiahao chen" }) },
);
assert.equal(mappedDashboardAuth.ok, true);
assert.equal(mappedDashboardAuth.viewer, "jiahao chen");
assert.equal(mappedDashboardAuth.role, "viewer");
assert.equal(mappedDashboardAuth.permissions.can_write, true);
assert.equal(mappedDashboardAuth.permissions.can_manage_access, false);
assert.equal(
  dashboardViewerForWriteToken("mapped-token", {
    DASHBOARD_WRITE_TOKEN_USERS: JSON.stringify({ "mapped-token": "agent-a" }),
    DASHBOARD_WRITE_TOKEN: "right",
  }),
  "agent-a",
);
assert.equal(
  dashboardWriteTokenIsAllowed("mapped-token", {
    DASHBOARD_WRITE_TOKEN_USERS: JSON.stringify({ "mapped-token": "jiahao chen" }),
    DASHBOARD_WRITE_TOKEN: "right",
  }),
  true,
);
assert.equal(
  dashboardCanWrite({
    DASHBOARD_WRITE_TOKEN_USERS: JSON.stringify({ "mapped-token": "jiahao chen" }),
    BLOB_READ_WRITE_TOKEN: "blob",
  }),
  false,
  "mapped dashboard viewer tokens must not make the hosted dashboard writable",
);
assert.equal(dashboardCanWrite({ DASHBOARD_WRITE_TOKEN_USERS: "{}", BLOB_READ_WRITE_TOKEN: "blob" }), false);
const individualDashboardTokenEnv = {
  DASHBOARD_WRITE_TOKEN_YANXIANG: "yanxiang-token",
  DASHBOARD_SESSION_SECRET: "independent-session-secret",
  BLOB_READ_WRITE_TOKEN: "blob",
};
const individualDashboardAuth = dashboardWriteAuth(
    { headers: { "x-dashboard-token": "yanxiang-token" } },
    individualDashboardTokenEnv,
);
assert.equal(individualDashboardAuth.ok, true);
assert.equal(individualDashboardAuth.viewer, "yanxiang");
assert.equal(individualDashboardAuth.role, "viewer");
assert.equal(dashboardWriteTokenIsAllowed("yanxiang-token", individualDashboardTokenEnv), true);
assert.equal(dashboardCanWrite(individualDashboardTokenEnv), false);
assert.throws(
  () => createDashboardSession("yanxiang", {
    DASHBOARD_WRITE_TOKEN_YANXIANG: "viewer-controlled-secret",
  }),
  /Dashboard session secret is not configured/,
  "viewer credentials must never become the session-signing secret",
);
assert.equal(
  dashboardCanWrite({ DASHBOARD_WRITE_TOKEN: "admin", BLOB_READ_WRITE_TOKEN: "blob" }),
  true,
  "the unique bootstrap administrator token should make the hosted dashboard writable",
);
const individualDashboardSession = createDashboardSession("yanxiang", individualDashboardTokenEnv, {
  now: new Date("2099-06-18T00:00:00.000Z"),
  maxAgeSeconds: 60,
});
const individualDashboardSessionAuth = dashboardSessionAuth(
    { headers: { cookie: `dashboard_session=${encodeURIComponent(individualDashboardSession)}` } },
    individualDashboardTokenEnv,
    { now: new Date("2099-06-18T00:00:30.000Z") },
);
assert.equal(individualDashboardSessionAuth.ok, true);
assert.equal(individualDashboardSessionAuth.viewer, "yanxiang");
assert.equal(individualDashboardSessionAuth.role, "viewer");
assert.match(dashboardTokenFingerprint("mapped-token"), /^sha256:[a-f0-9]{16}$/);
assert.notEqual(dashboardTokenFingerprint("mapped-token"), dashboardTokenFingerprint("other-token"));
assert.equal(
  dashboardViewerForWriteToken("right", { DASHBOARD_WRITE_TOKEN: "right", DASHBOARD_WRITE_USER: "boris" }),
  "jingxiang",
  "the bootstrap administrator identity must stay reserved even when a legacy viewer-name variable remains deployed",
);
const dashboardSessionEnv = { DASHBOARD_WRITE_TOKEN: "right" };
const dashboardSession = createDashboardSession("jiahao chen", dashboardSessionEnv, {
  now: new Date("2099-06-18T00:00:00.000Z"),
  maxAgeSeconds: 60,
});
assert.equal(dashboardSession.includes("right"), false, "signed dashboard sessions must not contain the write token");
const dashboardSessionRequest = {
  headers: { cookie: `dashboard_session=${encodeURIComponent(dashboardSession)}` },
};
const dashboardSessionAuthResult = dashboardSessionAuth(dashboardSessionRequest, dashboardSessionEnv, {
    now: new Date("2099-06-18T00:00:30.000Z"),
  });
assert.equal(dashboardSessionAuthResult.ok, true);
assert.equal(dashboardSessionAuthResult.viewer, "jiahao chen");
assert.equal(dashboardSessionAuthResult.role, "viewer");
assert.equal(dashboardWriteAuth(dashboardSessionRequest, dashboardSessionEnv).viewer, "jiahao chen");
assert.deepEqual(
  dashboardSessionAuth({ headers: { cookie: `dashboard_session=${encodeURIComponent(`${dashboardSession}x`)}` } }, dashboardSessionEnv),
  { ok: false, status: 401, error: "Invalid dashboard session" },
);
assert.deepEqual(
  dashboardSessionAuth(dashboardSessionRequest, dashboardSessionEnv, {
    now: new Date("2099-06-18T00:01:01.000Z"),
  }),
  { ok: false, status: 401, error: "Expired dashboard session" },
);
assert.equal(
  dashboardProvidedWriteToken({ headers: { "x-dashboard-token": "abc" } }),
  "abc",
);
assert.equal(
  dashboardProvidedWriteToken({ headers: { authorization: "Bearer abc" } }),
  "abc",
);
assert.equal(
  vercelBlobReadUrl({
    url: "https://example.com/cached-public-dashboard.json",
    downloadUrl: "https://example.com/current-dashboard.json?download=1",
  }),
  "https://example.com/current-dashboard.json?download=1",
  "dashboard Blob reads should prefer downloadUrl so overwrite verification bypasses the public CDN cache",
);
assert.equal(
  vercelBlobReadUrl({
    downloadUrl: "https://example.com/private-dashboard.json",
  }),
  "https://example.com/private-dashboard.json",
  "dashboard Blob reads should still fall back to downloadUrl when no public URL exists",
);
assert.equal(blobEtagsMatch('W/"fresh"', '"fresh"'), true);
assert.equal(blobEtagsMatch('"stale"', '"fresh"'), false);
class BlobPreconditionFailedError extends Error {}
const sdkShapedConflict = new BlobPreconditionFailedError("Vercel Blob: Precondition failed: ETag mismatch.");
assert.equal(sdkShapedConflict.name, "Error", "the current Vercel Blob SDK does not override Error.name");
assert.equal(isBlobPreconditionFailedError(sdkShapedConflict), true);
const privateBlobRead = await readVercelBlobSnapshot({
  env: { BLOB_READ_WRITE_TOKEN: "test-token" },
  blobApi: {
    async get(pathname, options) {
      assert.equal(pathname, "dashboard-state-private/embodied-ai-dashboard.json");
      assert.equal(options.access, "private");
      return {
        stream: new Response(JSON.stringify(projectTableSnapshot)).body,
        blob: { pathname, etag: '"private"' },
      };
    },
    async head() {
      throw new Error("private reads must not fall back to public metadata");
    },
  },
});
assert.equal(privateBlobRead.blob.etag, '"private"');
assert.equal(privateBlobRead.snapshot.projects[0].project_id, "general");
const legacyFallbackRead = await readVercelBlobSnapshot({
  env: { BLOB_READ_WRITE_TOKEN: "test-token" },
  retryDelays: [0],
  blobApi: {
    async get() {
      throw new Error("Vercel Blob: Failed to fetch blob: 400 Bad Request");
    },
    async head(pathname) {
      assert.equal(pathname, "dashboard-state/embodied-ai-dashboard.json");
      return {
        pathname,
        etag: '"legacy"',
        url: "https://example.com/legacy-dashboard.json",
      };
    },
  },
  fetchImpl: async () => new Response(JSON.stringify(projectTableSnapshot), {
    status: 200,
    headers: { etag: '"legacy"' },
  }),
});
assert.equal(legacyFallbackRead.blob.legacy_public, true);
assert.equal(legacyFallbackRead.blob.legacy_public_pathname, "dashboard-state/embodied-ai-dashboard.json");
let blobFetchCount = 0;
const fakeBlobSnapshot = projectTableSnapshot;
const freshBlobRead = await readVercelBlobSnapshot({
  env: { BLOB_READ_WRITE_TOKEN: "test-token" },
  pathname: "dashboard-state/test.json",
  retryDelays: [0, 0],
  blobApi: {
    BlobNotFoundError: class BlobNotFoundError extends Error {},
    async head() {
      return {
        pathname: "dashboard-state/test.json",
        url: "https://example.com/test.json",
        downloadUrl: "https://example.com/test.json?download=1",
        etag: '"fresh"',
      };
    },
  },
  fetchImpl: async () => {
    blobFetchCount += 1;
    return new Response(JSON.stringify(fakeBlobSnapshot), {
      status: 200,
      headers: { etag: blobFetchCount === 1 ? 'W/"stale"' : 'W/"fresh"' },
    });
  },
  sleep: async () => {},
});
assert.equal(blobFetchCount, 2, "Blob reads should retry until the content ETag matches head");
assert.equal(freshBlobRead.blob.etag, '"fresh"');
assert.equal(freshBlobRead.snapshot.projects[0].project_id, "general");
const staleRemoteState = normalizeDashboardSnapshot({
  ...projectTableSnapshot,
  updated_at: "2026-01-01T00:00:00.000Z",
});
const newerBundledRead = await loadVercelDashboardSnapshot({
  env: { BLOB_READ_WRITE_TOKEN: "test-token" },
  retryDelays: [0],
  blobApi: {
    async get() {
      return {
        stream: new Response(JSON.stringify(staleRemoteState)).body,
        blob: { pathname: "dashboard-state-private/embodied-ai-dashboard.json", etag: '"stale"' },
      };
    },
  },
});
assert.equal(
  newerBundledRead.meta.storage,
  "bundled-json-newer-than-blob",
  "a stale production Blob must not hide a newer dashboard state bundled in the deployment",
);
assert.equal(
  newerBundledRead.snapshot.projects.length,
  state.projects.length,
  "newer bundled state should be returned intact when it supersedes the Blob",
);
const blobReadFailedBundledRead = await loadVercelDashboardSnapshot({
  env: { BLOB_READ_WRITE_TOKEN: "test-token" },
  retryDelays: [0],
  blobApi: {
    async get() {
      throw new Error("Dashboard blob dashboard-state-private/embodied-ai-dashboard.json remained stale after retries");
    },
  },
});
assert.equal(
  blobReadFailedBundledRead.meta.storage,
  "bundled-json-blob-read-failed",
  "a failed Blob read should still serve the deployed bundled dashboard state",
);
assert.equal(blobReadFailedBundledRead.snapshot.projects.length, state.projects.length);
const fakeBlobWrites = [];
await writeVercelBlobSnapshot(projectTableSnapshot, {
  env: { BLOB_READ_WRITE_TOKEN: "test-token" },
  pathname: "dashboard-state/test-write.json",
  ifMatch: 'W/"current"',
  previousSnapshot: { ...projectTableSnapshot, audit_log: [{ audit_id: "private-history" }] },
  blobApi: {
    async put(pathname, body, options) {
      fakeBlobWrites.push({ pathname, body: JSON.parse(body), options });
      return { pathname, url: `https://example.com/${pathname}`, etag: '"written"' };
    },
  },
});
assert.equal(fakeBlobWrites.length, 1, "Blob backups must be opt-in");
assert.equal(fakeBlobWrites[0].options.access, "private", "dashboard state must be stored in a private Blob");
assert.equal(fakeBlobWrites[0].options.ifMatch, '"current"', "weak read ETags must be normalized before conditional Blob writes");
fakeBlobWrites.length = 0;
await writeVercelBlobSnapshot(projectTableSnapshot, {
  env: { BLOB_READ_WRITE_TOKEN: "test-token", DASHBOARD_ENABLE_BLOB_BACKUP: "1" },
  pathname: "dashboard-state/test-write.json",
  previousSnapshot: { ...projectTableSnapshot, audit_log: [{ audit_id: "private-history" }] },
  now: new Date("2026-07-10T00:00:00.000Z"),
  blobApi: {
    async put(pathname, body, options) {
      fakeBlobWrites.push({ pathname, body: JSON.parse(body), options });
      return { pathname, url: `https://example.com/${pathname}`, etag: '"written"' };
    },
  },
});
assert.equal(fakeBlobWrites.length, 2);
assert.equal(fakeBlobWrites[0].options.access, "private");
assert.equal(fakeBlobWrites[1].options.access, "private");
assert.deepEqual(fakeBlobWrites[1].body.audit_log, [], "opt-in backups must not retain write audit history");

assert.deepEqual(
  dashboardErrorResponse(new SyntaxError("Unexpected token")),
  { status: 400, error: "Invalid JSON request body" },
);
assert.deepEqual(
  dashboardErrorResponse(sdkShapedConflict),
  { status: 409, error: "Dashboard state changed; retry the request" },
);
assert.deepEqual(
  dashboardErrorResponse(new Error("Task not found: task_missing")),
  { status: 404, error: "Task not found: task_missing" },
);
assert.deepEqual(
  dashboardErrorResponse(new Error("Dashboard write is outside the viewer's visible scope")),
  { status: 403, error: "Dashboard write is outside the viewer's visible scope" },
);
assert.deepEqual(
  dashboardErrorResponse(new Error("secret upstream failure")),
  { status: 500, error: "Dashboard request failed" },
  "unexpected server failures must not expose internal error text",
);
const healthyDashboard = await getDashboardHealth({
  env: {
    BLOB_READ_WRITE_TOKEN: "blob-token",
    DASHBOARD_WRITE_TOKEN: "write-token",
  },
  loadSnapshot: async () => ({
    snapshot: projectTableSnapshot,
    meta: { storage: "vercel-blob", blob_etag: '"fresh"' },
  }),
});
assert.equal(healthyDashboard.ok, true);
assert.equal(healthyDashboard.storage, "vercel-blob");
assert.equal(healthyDashboard.state.projects, 1);
assert.equal(healthyDashboard.state.tasks, 0);
assert.equal(healthyDashboard.writable, true);
const bundledSupersedesBlobDashboard = await getDashboardHealth({
  env: {
    BLOB_READ_WRITE_TOKEN: "blob-token",
    DASHBOARD_WRITE_TOKEN: "write-token",
  },
  loadSnapshot: async () => ({
    snapshot: projectTableSnapshot,
    meta: { storage: "bundled-json-newer-than-blob", blob_etag: '"stale"' },
  }),
});
assert.equal(bundledSupersedesBlobDashboard.ok, true);
assert.equal(bundledSupersedesBlobDashboard.storage, "bundled-json-newer-than-blob");
assert.equal(bundledSupersedesBlobDashboard.writable, true);
const bundledAfterBlobReadFailureDashboard = await getDashboardHealth({
  env: {
    BLOB_READ_WRITE_TOKEN: "blob-token",
    DASHBOARD_WRITE_TOKEN: "write-token",
  },
  loadSnapshot: async () => ({
    snapshot: projectTableSnapshot,
    meta: { storage: "bundled-json-blob-read-failed" },
  }),
});
assert.equal(bundledAfterBlobReadFailureDashboard.ok, true);
assert.equal(bundledAfterBlobReadFailureDashboard.storage, "bundled-json-blob-read-failed");
assert.equal(bundledAfterBlobReadFailureDashboard.writable, true);
const unhealthyDashboard = await getDashboardHealth({
  env: { BLOB_READ_WRITE_TOKEN: "blob-token", DASHBOARD_WRITE_TOKEN: "write-token" },
  loadSnapshot: async () => { throw new Error("Blob is unavailable"); },
});
assert.deepEqual(unhealthyDashboard, {
  ok: false,
  mode: "vercel-dashboard-api",
  storage: "vercel-blob",
  writable: false,
  state: { ok: false, error: "Dashboard state unavailable" },
});

const projectBucketNames = new Set((state.portfolio.project_buckets || []).map((bucket) => bucket.bucket));
assert.deepEqual(projectBucketNames, new Set(["research", "engineering", "survey", "archive"]));
for (const project of state.projects) {
  assert.ok(projectBucketNames.has(project.doc.bucket), `Unexpected project bucket ${project.doc.bucket}`);
  assert.notEqual(project.doc.bucket, "active", `Project bucket must not use TODO status name: ${project.doc.project_id}`);
}
const knownTaskIds = new Set(state.tasks.map((task) => task.task_id));
for (const project of state.projects) {
  for (const taskId of project.doc.task_ids || []) {
    assert.ok(knownTaskIds.has(taskId), `Project ${project.doc.project_id} references missing task_id ${taskId}`);
  }
}
const umiProject = state.projects.find((project) => project.doc.project_id === "umi-world-model")?.doc;
assert.ok(umiProject, "UMI World Model project must stay mounted in dashboard state");
const tactileWamProject = state.projects.find((project) => project.doc.project_id === "tactile-wam")?.doc;
assert.ok(tactileWamProject, "Daimon VTAM / Tactile-WAM project must stay mounted in dashboard state");
const realRobotInfraProject = state.projects.find((project) => project.doc.project_id === "real-robot-infra")?.doc;
assert.ok(realRobotInfraProject, "PrometheusV4 project must stay mounted in dashboard state");
assert.match(realRobotInfraProject.title || "", /^PrometheusV4:/, "the former Infra card should use the PrometheusV4 title");
assert.match(realRobotInfraProject.summary || "", /Franka \+ Wuji and Cobot Magic/, "PrometheusV4 should name both current hardware branches");
assert.equal(realRobotInfraProject.details?.length, 3, "PrometheusV4 should retain three concise architecture details");
assert.equal(realRobotInfraProject.intro_table || null, null, "PrometheusV4 should not duplicate its architecture in an intro table");
assert.equal(realRobotInfraProject.hide_intro, false, "PrometheusV4 should expose its durable architecture intro");
assert.ok(
  (realRobotInfraProject.references || []).some((reference) => reference?.url === "https://github.com/LV-Robotics-Lab/PrometheusV4"),
  "PrometheusV4 should link to its repository",
);
assert.ok(
  (realRobotInfraProject.risks_decisions || []).some((decision) => String(decision).includes("legacy Real-Robot Lab Infra TODO set was closed")),
  "PrometheusV4 should retain the legacy Infra closure boundary",
);
const realRobotInfraTaskIds = new Set([
  ...(realRobotInfraProject.task_ids || []),
  ...state.tasks.filter((task) => task.project_id === "real-robot-infra").map((task) => task.task_id),
]);
assert.equal(
  state.tasks.filter((task) => realRobotInfraTaskIds.has(task.task_id) && task.status !== "done").length,
  0,
  "PrometheusV4 should have no open legacy Infra tasks after the formal transition",
);
const dexGelloProject = state.projects.find((project) => project.doc.project_id === "dex-gello")?.doc;
const dexoraProject = state.projects.find((project) => project.doc.project_id === "dexora-rl100-dexhand")?.doc;
assert.ok(dexGelloProject, "DexGELLO project must stay mounted in dashboard state");
assert.equal(dexoraProject?.hidden, true, "the standalone Dexora survey card should be hidden after merging into DexGELLO");
for (const url of ["https://github.com/ZZongzheng0918/Dexora", "https://github.com/Lei-Kun/RL-100"]) {
  assert.ok(
    (dexGelloProject.references || []).some((reference) => reference?.url === url),
    `DexGELLO should retain the merged offline-to-online reference ${url}`,
  );
}
const demoQueue = state.tasks
  .filter((task) => task.project_id === "real-robot-demos" && /^Demo \d{2} ·/.test(task.title || ""))
  .sort((left, right) => left.title.localeCompare(right.title));
assert.equal(demoQueue.length, 9, "the real-robot demo queue should contain Demo 01 through Demo 09");
assert.deepEqual(
  demoQueue.map((task) => task.title.slice(0, 7)),
  Array.from({ length: 9 }, (_, index) => `Demo ${String(index + 1).padStart(2, "0")}`),
  "the real-robot demo queue should retain its authoritative order",
);
assert.deepEqual(
  demoQueue.map((task) => task.status),
  ["active", "active", "todo", "todo", "todo", "todo", "todo", "todo", "todo"],
  "only the first two real-robot demos should be ongoing",
);
assert.equal(umiProject.subprojects?.length, 3, "UMI intro must keep exactly the three stage cards");
const umiStage1Card = (umiProject.subprojects || []).find((entry) => entry?.label === "A");
const umiStage2Card = (umiProject.subprojects || []).find((entry) => entry?.label === "B");
const umiStage3Card = (umiProject.subprojects || []).find((entry) => entry?.label === "C");
assert.equal(
  umiStage1Card?.output_url,
  "https://umi-world-model-atlas-2026.lv-robotics-la140577.chatgpt.site/",
  "UMI Stage 1 card must link to the published Atlas webpage",
);
assert.match(
  umiProject.summary || "",
  /world model outputs video only/i,
  "UMI Stage 1 framing must keep video generation separate from action recovery",
);
assert.match(
  umiStage1Card?.body || "",
  /independent visual IDM/i,
  "UMI Stage 1 card must keep IDM independent from the dual-mode world model",
);
assert.equal(
  umiStage2Card?.output_url,
  "https://layered-video-benchmark.leitherdo.chatgpt.site/",
  "UMI Stage 2 card must link to the published layer decomposition webpage",
);
assert.equal(
  umiStage3Card?.output_url,
  "https://gammaworld-training-atlas.linslabnus.chatgpt.site/stage-3",
  "UMI Stage 3 card must link to the published Atlas subpage",
);
assert.equal(
  umiProject.layer_utility?.title,
  "Layered Data Utility",
  "the dashboard must retain the durable Layered Data Utility map in the UMI intro",
);
assert.deepEqual(
  (umiProject.layer_utility?.layers || []).map((layer) => layer?.name),
  ["Scene / Background", "Object(s) / Contact", "Robot(s) / End-Effector"],
  "the Layered Data Utility map must retain all three recomposable layers",
);
assert.equal(
  umiProject.layer_utility?.layers?.[2]?.target,
  "State / Action Check",
  "the robot layer must support WAM state/action consistency without restoring IDM as the Stage 3 identity",
);
assert.equal(
  umiProject.layer_utility?.caption,
  undefined,
  "Layered Data Utility prose belongs on the Atlas rather than below dashboard links",
);
for (const layer of umiProject.layer_utility?.layers || []) {
  assert.equal(layer?.summary, undefined, `${layer?.layer || "layer"} dashboard card must not duplicate Atlas prose`);
  for (const group of layer?.groups || []) {
    assert.equal(group?.note, undefined, `${group?.label || "group"} dashboard group must remain link-only`);
    for (const repository of group?.repositories || []) {
      assert.equal(repository?.note, undefined, `${repository?.label || "repository"} dashboard link must remain link-only`);
    }
  }
}
assert.ok(
  (umiProject.references || []).some(
    (reference) => reference?.url === "https://umi-world-model-atlas-2026.lv-robotics-la140577.chatgpt.site/",
  ),
  "UMI references must retain the published Stage 1 Atlas link",
);
assert.ok(
  (umiProject.references || []).some(
    (reference) => reference?.url === "https://gammaworld-training-atlas.linslabnus.chatgpt.site/stage-3",
  ),
  "UMI references must retain the published Stage 3 report link",
);
assert.ok(
  (umiProject.references || []).some(
    (reference) => reference?.url === "https://research.neoteai.com/n0-twam/",
  ),
  "UMI references must retain N(0)-TWAM as a gated Stage 1 tactile-extension reference",
);
assert.equal(
  tactileWamProject.title,
  "Daimon VTAM / Tactile-WAM: Predictive Contact Intelligence",
  "the project title must use the canonical Daimon spelling",
);
for (const url of [
  "https://research.neoteai.com/n0-foundation/",
  "https://huggingface.co/datasets/NeoteAIEmbodied/OpenNeoData",
  "https://research.neoteai.com/n0-vtla/",
  "https://research.neoteai.com/n0-twam/",
]) {
  assert.ok(
    (tactileWamProject.references || []).some((reference) => reference?.url === url),
    `Daimon VTAM must retain the N(0) reference ${url}`,
  );
}
assert.ok(
  (tactileWamProject.details || []).some((detail) =>
    String(typeof detail === "string" ? detail : detail?.text).includes("N(0)-TWAM transfer decision 2026-07-26")),
  "Daimon VTAM must retain the reviewed N(0)-TWAM transfer decision",
);
const n0ReleaseAuditTaskId = "task_tactile_wam_n0_release_audit_20260726";
const n0ReleaseAuditTask = state.tasks.find((task) => task.task_id === n0ReleaseAuditTaskId);
assert.equal(n0ReleaseAuditTask?.project_id, "tactile-wam");
assert.equal(n0ReleaseAuditTask?.status, "todo");
assert.equal(n0ReleaseAuditTask?.priority, "high");
assert.equal(n0ReleaseAuditTask?.due_at, "2026-08-01");
assert.equal(tactileWamProject.task_ids?.includes(n0ReleaseAuditTaskId), true);
assert.doesNotMatch(
  JSON.stringify({
    portfolio: state.portfolio,
    projects: state.projects.map((project) => project.doc),
    tasks: state.tasks,
  }),
  /DaiMeng/,
  "dashboard display text must not reintroduce the incorrect DaiMeng spelling",
);
assert.equal(
  Boolean(umiProject.timeline?.sprint_due),
  false,
  "UMI intro timeline sprint due dates belong in TODO due_at, not the project intro",
);
for (const milestone of umiProject.timeline?.milestones || []) {
  assert.equal(
    milestone.status === "active" && Boolean(milestone.date),
    false,
    `UMI active milestone ${milestone.milestone_id || milestone.title} has a date that belongs in TODO due_at`,
  );
}
const daimonPost2000TaskId = "task_umi_stage1_daimon_post2000_smoke_20260707";
const daimonPost2000Task = state.tasks.find((task) => task.task_id === daimonPost2000TaskId);
assert.equal(
  daimonPost2000Task?.project_id,
  "tactile-wam",
  "Daimon causal_robot post-2000 smoke TODO belongs under Daimon VTAM / Tactile-WAM, not UMI",
);
assert.equal(
  umiProject.task_ids?.includes(daimonPost2000TaskId),
  false,
  "UMI project task_ids must not include the Daimon causal_robot post-2000 smoke TODO",
);
assert.equal(
  tactileWamProject.task_ids?.includes(daimonPost2000TaskId),
  true,
  "Daimon VTAM / Tactile-WAM task_ids should include the causal_robot post-2000 smoke TODO",
);
const daimonOperationalPattern = /causal_robot_daimon|Daimon materialized|daimon_materialized|Daimon materialization|\/mnt\/data\/datasets\/daimon|post-2000 smoke|iter_000002000|10Kh queue\/download gate/i;
for (const task of state.tasks.filter((candidate) => candidate.project_id === "umi-world-model" && candidate.status !== "done")) {
  const taskText = [
    task.title,
    task.description,
    ...(task.comments || []).map((comment) => comment.body),
  ].join("\n");
  assert.doesNotMatch(
    taskText,
    daimonOperationalPattern,
    `Open UMI task ${task.task_id} contains Daimon operational-gate language that belongs under tactile-wam`,
  );
}
assert.deepEqual(
  state.projects
    .filter((project) => (project.doc.task_ids || []).length > 0 && project.doc.hide_workstream)
    .map((project) => project.doc.project_id),
  [],
  "projects with explicit task_ids must keep their task workstream visible",
);

const dashboardSource = await readFile(new URL("../dashboard/index.html", import.meta.url), "utf8");
const agentsSource = await readFile(new URL("../AGENTS.md", import.meta.url), "utf8");
const vercelApiSource = await readFile(new URL("../scripts/dashboard-vercel-api.mjs", import.meta.url), "utf8");
const vercelConfig = JSON.parse(await readFile(new URL("../vercel.json", import.meta.url), "utf8"));
const workflowSource = await readFile(new URL("../.github/workflows/vercel-build-check.yml", import.meta.url), "utf8");
const globalHeaders = vercelConfig.headers.find((rule) => rule.source === "/(.*)")?.headers || [];
const contentSecurityPolicy = globalHeaders.find((header) => header.key === "Content-Security-Policy")?.value || "";
assert.match(contentSecurityPolicy, /object-src 'none'/);
assert.match(contentSecurityPolicy, /frame-ancestors 'self'/);
assert.match(contentSecurityPolicy, /base-uri 'self'/);
assert.ok(
  vercelConfig.functions?.["api/dashboard/*.js"]?.maxDuration >= 20,
  "dashboard functions need enough runtime for Blob cache-coherence retries",
);
assert.match(workflowSource, /playwright install --with-deps chromium/);
assert.match(workflowSource, /npm run test:dashboard:e2e/);
assert.match(
  dashboardSource,
  /function projectTasksFor\(/,
  "dashboard should resolve project tasks through a helper that can include explicit task_ids",
);
assert.match(
  dashboardSource,
  /const tasks = projectTasksFor\(projectDoc, taskDoc\.tasks\)/,
  "bucket task stats should include explicit project task_ids",
);
assert.match(
  dashboardSource,
  /sortTasks\(projectTasksFor\(projectDoc \|\| \{ project_id: projectId \}, tasks\)\)/,
  "project rendering should include explicit project task_ids",
);
const projectIds = new Set(state.projects.map((project) => project.doc.project_id));
for (const projectId of projectIds) {
  assert.equal(
    dashboardSource.includes(`"${projectId}"`) || dashboardSource.includes(`'${projectId}'`),
    false,
    `dashboard/index.html should not embed literal project_id ${projectId}`,
  );
}
assert.doesNotMatch(
  dashboardSource,
  /project(?:Doc|Ref)?\.project_id\s*[!=]==?\s*["']/,
  "dashboard/index.html should not branch on literal project_id values",
);
assert.doesNotMatch(
  dashboardSource,
  /<script src="supabase-config\.js"><\/script>/,
  "dashboard must not load legacy Supabase config unless ?supabase=1 is requested",
);
assert.match(
  dashboardSource,
  /<base href="\/dashboard\/">[\s\S]+<link rel="stylesheet" href="print\.css">/,
  "dashboard must set a /dashboard/ base URL so Vercel clean URL /dashboard still resolves CSS, state, images, and legacy config under /dashboard/",
);
assert.match(
  dashboardSource,
  /function loadLegacySupabaseConfig\(\)/,
  "legacy Supabase mode should dynamically load its config",
);
assert.doesNotMatch(
  dashboardSource,
  /function (?:setSupabaseSyncStatus|isSupabaseWritable|insertSupabaseTask|updateSupabaseTaskStatus|insertSupabaseComment)\b/,
  "generic dashboard backend helpers should not keep Supabase-prefixed names",
);
assert.match(
  dashboardSource,
  /function setDashboardBackendSyncStatus\(\)/,
  "dashboard should expose generic backend sync status naming",
);
assert.match(
  dashboardSource,
  /task-update/,
  "dashboard should include task-update in the copied agent prompt",
);
assert.match(
  dashboardSource,
  /project-update/,
  "dashboard should include project-update in the copied agent prompt",
);
assert.deepEqual(
  vercelConfig.rewrites?.find((rewrite) => rewrite.source === "/api/dashboard/project-update"),
  {
    source: "/api/dashboard/project-update",
    destination: "/api/dashboard/project-table-row?operation=project-update",
  },
  "project-update should reuse the existing project mutation function on the Vercel Hobby function budget",
);
assert.deepEqual(
  vercelConfig.rewrites?.find((rewrite) => rewrite.source === "/api/dashboard/project-create"),
  {
    source: "/api/dashboard/project-create",
    destination: "/api/dashboard/project-table-row?operation=project-create",
  },
  "project-create should reuse the existing project mutation function on the Vercel Hobby function budget",
);
assert.deepEqual(
  vercelConfig.rewrites?.find((rewrite) => rewrite.source === "/api/dashboard/portfolio-update"),
  {
    source: "/api/dashboard/portfolio-update",
    destination: "/api/dashboard/project-table-row?operation=portfolio-update",
  },
  "portfolio-update should reuse the existing project mutation function on the Vercel Hobby function budget",
);
assert.equal(
  (await readdir(new URL("../api/dashboard", import.meta.url)))
    .filter((name) => name.endsWith(".js"))
    .length,
  12,
  "dashboard API should remain within the Vercel Hobby limit of 12 serverless functions",
);
assert.match(
  dashboardSource,
  /task-comment-delete/,
  "dashboard should route comment deletion through a hosted/local API endpoint",
);
assert.match(
  vercelApiSource,
  /handleDashboardAuditLog/,
  "Vercel dashboard API should expose a token-protected audit log endpoint",
);
assert.match(
  vercelApiSource,
  /appendSnapshotAuditEvent\(result\.snapshot, auditEvent\)/,
  "Vercel dashboard writes should append an audit event before writing the Blob snapshot",
);
assert.match(
  vercelApiSource,
  /const author = optionalString\(auth\.viewer\) \|\| "Vercel dashboard"/,
  "dashboard comment authors should come from the token-bound viewer, not a client-provided author field",
);
assert.match(
  dashboardSource,
  /let vercelMutationQueue = Promise\.resolve\(\);/,
  "dashboard should keep hosted writes in a client-side queue so rapid TODO updates do not race the Blob snapshot",
);
assert.match(
  dashboardSource,
  /function enqueueVercelMutation\(operation\)/,
  "dashboard should expose a helper for serializing hosted write operations",
);
assert.match(
  dashboardSource,
  /return enqueueVercelMutation\(async \(\) => \{/,
  "dashboard hosted POSTs should be queued instead of sent in parallel",
);
assert.match(
  vercelApiSource,
  /let mutationQueue = Promise\.resolve\(\);/,
  "Vercel dashboard API should serialize same-instance Blob mutations",
);
assert.match(
  vercelApiSource,
  /mutationQueue = run\.catch\(\(\) => undefined\);/,
  "Vercel dashboard API mutation queue should continue after failed writes",
);
assert.doesNotMatch(
  dashboardSource,
  /page-agent|PageAgent|pageAgent|data-page-agent/i,
  "dashboard should not expose Page Agent controls or load the Page Agent bundle",
);
assert.match(
  dashboardSource,
  /milestone\.title, milestone\.label, milestone\.name, milestone\.summary, milestone\.note/,
  "dashboard timeline chips should support current milestone label/name/summary/note fields, not only legacy title fields",
);
assert.match(
  dashboardSource,
  /subproject\.title, subproject\.name, subproject\.id[\s\S]+subproject\.body, subproject\.summary, subproject\.note[\s\S]+subproject\.output, subproject\.deliverable, subproject\.status/,
  "dashboard subproject cards should support current name/summary/status fields, not only legacy title/body/output fields",
);
assert.match(
  dashboardSource,
  /subproject\.output_url, subproject\.url[\s\S]+createExternalLink\(outputUrl, outputText\)[\s\S]+subproject-link/,
  "dashboard subproject cards should render explicit webpage outputs as safe links",
);
assert.match(
  dashboardSource,
  /function createReferenceItem\(reference, index\)/,
  "dashboard should render project-level knowledge-base reference links",
);
assert.match(
  dashboardSource,
  /function renderProjectReferences\(projectElement, references\)/,
  "dashboard should expose a project reference panel renderer",
);
assert.match(
  dashboardSource,
  /renderProjectReferences\(projectElement, projectDoc\.references\)/,
  "project rendering should bind projectDoc.references into the reference panel",
);
assert.match(
  dashboardSource,
  /reference\.title, reference\.label, reference\.url[\s\S]+reference\.notes, reference\.summary, reference\.reason/,
  "reference links should support title/label/url and notes/summary/reason fields",
);
assert.match(
  dashboardSource,
  /data-agent-prompt-copy/,
  "dashboard should expose a copy button for agent task-update prompts",
);
assert.match(
  dashboardSource,
  /function dashboardAgentPromptText\(\)/,
  "dashboard should generate the agent task-update prompt client-side",
);
assert.match(
  dashboardSource,
  /class="dashboard-locked"/,
  "dashboard should start behind a locked pre-read access gate",
);
assert.match(
  dashboardSource,
  /data-dashboard-access-form[\s\S]+DASHBOARD_WRITE_TOKEN[\s\S]+auth\?\.viewer[\s\S]+validateDashboardAccess/,
  "dashboard should validate the token and use the token-bound viewer before loading readable state",
);
assert.match(
  dashboardSource,
  /fetch\(`\$\{vercelApiBase\}\/session`[\s\S]+method: "POST"[\s\S]+initDashboardAccessGate\(\)/,
  "dashboard should exchange the token for a server-managed session and reuse it on the next visit",
);
assert.doesNotMatch(
  dashboardSource,
  /dashboard\.vercel-write-token|localStorage\.setItem\([^)]*token|sessionStorage\.setItem\([^)]*token/,
  "dashboard bearer tokens must not be persisted in browser storage",
);
assert.doesNotMatch(
  dashboardSource.match(/<form class="dashboard-access-card"[\s\S]*?<\/form>/)?.[0] || "",
  /name="viewer"|elements\.viewer/,
  "dashboard viewer identity must be bound to the token, not entered by the visitor",
);
assert.match(
  dashboardSource,
  /data-access-settings-open[\s\S]+data-access-user-create[\s\S]+name="viewer"/,
  "dashboard administrator settings should expose viewer provisioning",
);
assert.match(
  dashboardSource,
  /dashboard-access-icon[\s\S]+Dashboard Token[\s\S]+Paste token[\s\S]+Unlock/,
  "dashboard access gate should be a compact token login form",
);
assert.doesNotMatch(
  dashboardSource,
  /Vercel Dashboard Access|输入写入 Token 后读取 Dashboard|验证通过后才加载项目状态|Unlock Dashboard/,
  "dashboard access gate should not include long explanatory login copy",
);
assert.match(
  dashboardSource,
  /data-dashboard-watermark[\s\S]+function updateDashboardWatermark\(\)/,
  "dashboard should render a user-specific full-screen watermark after unlock",
);
assert.match(
  dashboardSource,
  /# Dashboard Backend Write Token[\s\S]+更新时间：2026-06-18 20:30 Asia\/Shanghai[\s\S]+删除评论 endpoint[\s\S]+访问者身份由后端根据 token 绑定返回/,
  "dashboard copied agent prompt should use the requested Chinese write-token prompt and token-bound viewer rule",
);
assert.doesNotMatch(
  dashboardSource,
  /每个 agent\/user 使用自己的 token|不要复用 boris token/,
  "dashboard copied agent prompt should not include multi-user token language for a private single-user token",
);
assert.match(
  dashboardSource,
  /fetch\(`\$\{vercelApiBase\}\/session`[\s\S]+method: "DELETE"[\s\S]+window\.location\.reload\(\)/,
  "dashboard lock should revoke the server-managed session before reloading",
);
assert.doesNotMatch(
  dashboardSource,
  /vercelTokenStorageKey|localStorage\.setItem\([^)]*vercelWriteToken|sessionStorage\.setItem\([^)]*vercelWriteToken/,
  "dashboard should never persist the bearer token in browser storage",
);
assert.doesNotMatch(
  dashboardSource,
  /\b[a-f0-9]{64}\b/i,
  "dashboard source must not hardcode a long write-token-like secret",
);
assert.match(
  dashboardSource,
  /function selectionIntersectsElement\(/,
  "dashboard collapsible text should detect active text selection before toggling",
);
assert.match(
  dashboardSource,
  /function shouldIgnoreTextToggleClick\(/,
  "dashboard collapsible text should ignore selection/drag clicks so copying expanded text does not collapse it",
);
assert.match(
  dashboardSource,
  /pointerMovedDuringTextToggle\(event, element\) \|\| selectionIntersectsElement\(element\)/,
  "dashboard text collapse click guard should treat pointer drag and selected text as non-toggle interactions",
);
assert.match(
  dashboardSource,
  /function sortCompletedTasks\(tasks\)[\s\S]+completedTaskSortValue\(b\) - completedTaskSortValue\(a\)/,
  "dashboard archive task list should sort completed tasks by latest completion time first",
);
assert.match(
  dashboardSource,
  /const completedTasks = sortCompletedTasks\(projectTasks\.filter\(\(task\) => getEffectiveStatus\(task\) === "done"\)\)/,
  "project archive should render completed tasks through the completion-time sorter",
);
assert.match(
  dashboardSource,
  /api\/dashboard\/state/,
  "dashboard agent prompt should point agents at the machine-readable state endpoint",
);
assert.match(
  dashboardSource,
  /api\/dashboard\/project-table-row/,
  "dashboard agent prompt should document the procurement table row update endpoint",
);
const procurementProject = state.projects.find((project) => project.doc.project_id === "general")?.doc;
assert.equal(
  procurementProject?.hidden,
  true,
  "The legacy procurement project should stay in state for history but remain hidden after moving to Notion",
);
assert.match(
  dashboardSource,
  /if \(isHiddenProject\(projectRef\)\) \{\s+return;\s+\}/,
  "hidden projects should not render as dashboard cards or contribute to bucket counts",
);
assert.deepEqual(
  procurementProject?.intro_table?.status_options,
  ["", "Ordered", "Arrived"],
  "Procurement status options should stay a three-state control: blank, ordered, arrived",
);
assert.match(
  dashboardSource,
  /function createProcurementStatusControl\(/,
  "procurement status should render through the same icon-menu pattern as TODO status",
);
assert.match(
  dashboardSource,
  /function procurementStatusRank\(row\)[\s\S]+statusDiff = procurementStatusRank\(a\) - procurementStatusRank\(b\)/,
  "procurement rows should render unpurchased rows first before falling back to updated_at sort",
);
assert.match(
  dashboardSource,
  /function isProcurementArchiveRow\(row\) \{[\s\S]+normalizeProcurementStatus\(row\?\.status\) === "Arrived"/,
  "procurement received rows should stay behind the bottom received-archive toggle",
);
assert.match(
  dashboardSource,
  /Show received archive \(\$\{archiveRows\.length\}\)/,
  "procurement table should keep the bottom received-archive toggle",
);
assert.doesNotMatch(
  dashboardSource,
  /createProcurementStatusSelect|procurement-status-select/,
  "procurement status should not use the old wide native select",
);
assert.match(
  await readFile(new URL("../dashboard/print.css", import.meta.url), "utf8"),
  /project-intro-table\[data-kind="procurement_table"\][\s\S]+min-width: 0;[\s\S]+table-layout: fixed;/,
  "procurement table should fit inside its card instead of enforcing a wide minimum width",
);
assert.match(
  await readFile(new URL("../dashboard/print.css", import.meta.url), "utf8"),
  /td\.procurement-actions \{[\s\S]+width: 72px;[\s\S]+overflow-wrap: normal;[\s\S]+white-space: nowrap;[\s\S]+word-break: normal;[\s\S]+\.procurement-edit-button \{[\s\S]+box-sizing: border-box;[\s\S]+inline-size: 48px;[\s\S]+min-inline-size: 48px;[\s\S]+white-space: nowrap;[\s\S]+word-break: keep-all;/,
  "procurement edit buttons should not wrap into vertical text in the compact action column",
);
assert.match(
  agentsSource,
  /https:\/\/jingxiangguo\.com\/api\/dashboard\/state/,
  "AGENTS.md should tell agents where to read dashboard task state",
);
assert.match(
  agentsSource,
  /DASHBOARD_WRITE_TOKEN[\s\S]+task-update[\s\S]+task-status[\s\S]+task-comment/,
  "AGENTS.md should document token-gated task update, status, and comment writes",
);
assert.match(
  agentsSource,
  /project-update[\s\S]+field names rather than patch contents in the audit log/,
  "AGENTS.md should document scoped project-card updates and metadata-only auditing",
);
assert.match(
  JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).scripts["vercel:seed-blob"],
  /seed-vercel-dashboard-blob\.mjs/,
  "Vercel Blob seed script should be available",
);
const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
assert.match(
  packageJson.scripts["vercel:pull-blob"],
  /pull-vercel-dashboard-blob\.mjs/,
  "Vercel Blob pull script should be available so local state mirrors hosted state",
);
assert.match(
  await readFile(new URL("../scripts/seed-vercel-dashboard-blob.mjs", import.meta.url), "utf8"),
  /Refusing to overwrite Vercel Blob from local JSON without --force/,
  "Vercel Blob seed script should refuse accidental local-to-remote overwrites",
);
assert.match(
  agentsSource,
  /Vercel Blob is the mutable source of truth[\s\S]+vercel:pull-blob[\s\S]+Do not use `npm run vercel:seed-blob`/,
  "AGENTS.md should document remote-first dashboard sync",
);

let dashboardWeeklyBriefEntries = [];
try {
  dashboardWeeklyBriefEntries = await readdir(
    new URL("../dashboard/weekly-briefs/", import.meta.url),
    { withFileTypes: true },
  );
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
assert.deepEqual(
  dashboardWeeklyBriefEntries.filter((entry) => entry.isDirectory()).map((entry) => entry.name),
  [],
  "dashboard/weekly-briefs must not contain dated archive directories; overwrite weekly-briefs/index.html instead",
);
assert.match(
  await readFile(new URL("../weekly-briefs/index.html", import.meta.url), "utf8"),
  /Weekly Brief/i,
  "weekly brief must have a single canonical root entry at weekly-briefs/index.html",
);

const legacyDeletedPaths = [
  "clock/index.html",
  "assets/img/clock/embodied-clock-rail-train.png",
  "assets/img/clock/embodied-clock-rail-train-v2.png",
  "assets/img/timeline/hci-lab.png",
  "assets/img/timeline/mpi.png",
  "assets/pdf/education/mpi-cert.pdf",
  "assets/pdf/education/mpi-invitation.pdf",
  "latex/main.pdf",
  "latex/main-full.pdf",
];
for (const legacyPath of legacyDeletedPaths) {
  await assert.rejects(
    readFile(new URL(`../${legacyPath}`, import.meta.url)),
    (error) => error.code === "ENOENT",
    `${legacyPath} is a deleted legacy artifact and should not be restored`,
  );
}

const timelineSource = await readFile(new URL("../content/timeline.json", import.meta.url), "utf8");
const homepageSource = await readFile(new URL("../index.html", import.meta.url), "utf8");
const mainJsSource = await readFile(new URL("../assets/js/main.js", import.meta.url), "utf8");
const latexSource = await readFile(new URL("../latex/main.tex", import.meta.url), "utf8");
const legacyReferenceSources = [
  dashboardSource,
  timelineSource,
  latexSource,
  homepageSource,
  mainJsSource,
].join("\n");
assert.doesNotMatch(
  legacyReferenceSources,
  /Max Planck|Human Computer Interaction|HCI Lab|hci\.cs|clock\/|assets\/img\/clock\/|assets\/img\/timeline\/(?:hci-lab|mpi)\.png|assets\/pdf\/education\/mpi-|main(?:-full)?\.pdf|dashboard\/weekly-briefs\/20\d{2}/,
  "legacy portfolio paths and removed MPI/HCI content must not be referenced",
);
const siteAssetVersion = mainJsSource.match(/SITE_ASSET_VERSION = '([^']+)'/)?.[1];
assert.ok(siteAssetVersion, "main.js must declare a non-empty SITE_ASSET_VERSION");
assert.equal(
  homepageSource.includes(`<script src="assets/js/main.js?v=${siteAssetVersion}"></script>`),
  true,
  "homepage must load main.js with the same version as SITE_ASSET_VERSION so stale scripts are not reused",
);
assert.equal(
  /<li id="news-phd-offer"/.test(homepageSource),
  false,
  "PhD offer news is now rendered from content/news.json via JS and should not be hardcoded in homepage HTML",
);
assert.equal(
  homepageSource.includes('<ul class="news-list" id="news-list">'),
  true,
  "homepage should keep a placeholder news list container that JS populates",
);
assert.match(
  homepageSource,
  /id="visitor-map-fallback"[\s\S]*?hidden/,
  "visitor map fallback must start hidden so it does not flash beside the injected map",
);
assert.doesNotMatch(
  homepageSource,
  /clustrmaps|clustrmap/i,
  "homepage must not keep old ClustrMaps embeds after switching visitor map providers",
);
assert.doesNotMatch(
  homepageSource,
  /<script src="assets\/js\/main\.js"><\/script>/,
  "homepage must not load an unversioned main.js",
);
assert.match(
  mainJsSource,
  /SITE_ASSET_VERSION = '[^']+'[\s\S]+fetch\(versionedUrl\)/,
  "main.js must version JSON content fetches so stale timeline data is not reused",
);
assert.doesNotMatch(
  mainJsSource,
  /page-agent|PageAgent|pageAgent/i,
  "homepage main.js must not load Page Agent",
);
assert.doesNotMatch(
  homepageSource,
  /Page Agent|page-agent/i,
  "homepage must not expose Page Agent controls",
);
const timelineDoc = JSON.parse(timelineSource);
const nusPhdItem = timelineDoc.edu.find((item) => item.id === "tl-nus-phd");
const lvLabItem = timelineDoc.res.find((item) => item.id === "tl-lv-lab");
assert.deepEqual(
  { sy: nusPhdItem.sy, sm: nusPhdItem.sm, dates: timelineDoc.details["tl-nus-phd"].dates },
  { sy: 2026, sm: 5, dates: "2026.05 - Present" },
  "NUS PhD should fill the removed MPI timeline gap from 2026.05 onward",
);
assert.deepEqual(
  { sy: lvLabItem.sy, sm: lvLabItem.sm, dates: timelineDoc.details["tl-lv-lab"].dates },
  { sy: 2026, sm: 5, dates: "2026.05 - Present" },
  "LV-Lab should fill the removed HCI Lab timeline gap from 2026.05 onward",
);

const fixedDate = new Date("2026-05-26T00:00:00.000Z");
assert.equal(makeTaskId("Demo Project", "Add TODO", new Set(), fixedDate), "task_demo_project_add_todo_20260526");
assert.equal(
  makeTaskId("Demo Project", "Add TODO", new Set(["task_demo_project_add_todo_20260526"]), fixedDate),
  "task_demo_project_add_todo_20260526_2",
);
const madeTask = makeTask({
  project_id: "demo",
  title: "Done task",
  status: "done",
  priority: "high",
}, new Set(), fixedDate);
assert.equal(madeTask.completed_at, "2026-05-26");
assert.equal(madeTask.completed_at_time, "2026-05-26T00:00:00.000Z");
assert.equal(madeTask.priority, "high");
assert.equal(validateTaskPriority("urgent"), "urgent");
const localUpdate = applyTaskStatus(madeTask, "active", new Date("2026-05-26T01:00:00.000Z"));
assert.equal(madeTask.status, "active");
assert.equal(localUpdate.completed_at, null);
assert.equal(localUpdate.completed_at_time, null);

const tempDir = await mkdtemp(path.join(tmpdir(), "dashboard-task-store-"));
try {
  const tempTasksPath = path.join(tempDir, "tasks.json");
  await writeFile(tempTasksPath, `${JSON.stringify({
    schema_version: "tasks.v1",
    updated_at: "2026-05-25T00:00:00.000Z",
    tasks: [{
      task_id: "task_demo_existing",
      project_id: "demo",
      title: "Existing",
      description: "",
      status: "todo",
      priority: "medium",
      assignee: null,
      result: null,
      comments: [],
      updated_at: "2026-05-25T00:00:00.000Z",
    }],
  }, null, 2)}\n`);

  await updateLocalTaskStatus("task_demo_existing", "done", {
    filePath: tempTasksPath,
    now: new Date("2026-05-26T02:00:00.000Z"),
  });
  const statusDoc = JSON.parse(await readFile(tempTasksPath, "utf8"));
  assert.equal(statusDoc.updated_at, "2026-05-26T02:00:00.000Z");
  assert.equal(statusDoc.tasks[0].completed_at, "2026-05-26");
  assert.equal(statusDoc.tasks[0].completed_at_time, "2026-05-26T02:00:00.000Z");

  await appendLocalTaskComment(
    "task_demo_existing",
    makeTaskComment("task_demo_existing", "Comment", "Test", new Date("2026-05-26T03:00:00.000Z")),
    { filePath: tempTasksPath },
  );
  const commentDoc = JSON.parse(await readFile(tempTasksPath, "utf8"));
  assert.equal(commentDoc.updated_at, "2026-05-26T03:00:00.000Z");
  assert.equal(commentDoc.tasks[0].comments.length, 1);

  await appendLocalTaskComment(
    "task_demo_existing",
    {
      comment_id: commentDoc.tasks[0].comments[0].comment_id,
      task_id: "task_demo_existing",
      author: "Test",
      kind: "comment",
      body: "Duplicate",
      created_at: "2026-05-26T02:30:00.000Z",
    },
    { filePath: tempTasksPath },
  );
  const duplicateDoc = JSON.parse(await readFile(tempTasksPath, "utf8"));
  assert.equal(duplicateDoc.updated_at, "2026-05-26T03:00:00.000Z");
  assert.equal(duplicateDoc.tasks[0].comments.length, 1);

  const deletedLocalComment = await deleteLocalTaskComment(
    "task_demo_existing",
    commentDoc.tasks[0].comments[0].comment_id,
    {
      filePath: tempTasksPath,
      now: new Date("2026-05-26T03:15:00.000Z"),
    },
  );
  const deletedLocalDoc = JSON.parse(await readFile(tempTasksPath, "utf8"));
  assert.equal(deletedLocalComment.body, "Comment");
  assert.equal(deletedLocalDoc.updated_at, "2026-05-26T03:15:00.000Z");
  assert.equal(deletedLocalDoc.tasks[0].comments.length, 0);

  const concurrentComments = Array.from({ length: 12 }, (_, index) => ({
    comment_id: `comment_concurrent_${index}`,
    task_id: "task_demo_existing",
    author: "Concurrent test",
    kind: "comment",
    body: `Concurrent comment ${index}`,
    created_at: `2026-05-26T03:${String(20 + index).padStart(2, "0")}:00.000Z`,
  }));
  await Promise.all(concurrentComments.map((comment) => appendLocalTaskComment(
    "task_demo_existing",
    comment,
    { filePath: tempTasksPath },
  )));
  const concurrentDoc = JSON.parse(await readFile(tempTasksPath, "utf8"));
  assert.deepEqual(
    new Set(concurrentDoc.tasks[0].comments.map((comment) => comment.comment_id)),
    new Set(concurrentComments.map((comment) => comment.comment_id)),
    "concurrent local mutations must not overwrite one another",
  );
  assert.deepEqual(
    (await readdir(tempDir)).sort(),
    ["tasks.json"],
    "atomic JSON writes must not leave temporary files behind",
  );

  await assert.rejects(
    appendLocalTaskComment(
      "task_demo_existing",
      {
        comment_id: "comment_wrong_task",
        task_id: "task_other",
        author: "Test",
        kind: "comment",
        body: "Wrong task",
        created_at: "2026-05-26T03:30:00.000Z",
      },
      { filePath: tempTasksPath },
    ),
    /belongs to task_other, not task_demo_existing/,
  );

  const urgentTask = await createLocalTask({
    project_id: "demo",
    title: "Urgent task",
    priority: "urgent",
  }, {
    filePath: tempTasksPath,
    now: new Date("2026-05-26T04:00:00.000Z"),
  });
  assert.equal(urgentTask.priority, "urgent");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}

const syncFixture = {
  portfolio: {
    portfolio_id: "demo-dashboard",
    title: "Demo",
    project_buckets: [{ bucket: "research" }],
  },
  projects: [{
    ref: { project_id: "demo", bucket: "research", status: "ongoing" },
    sort_order: 0,
    doc: {
      project_id: "demo",
      title: "Demo",
      bucket: "research",
      status: "ongoing",
      description: "Demo project",
    },
  }],
  tasks: [{
    task_id: "task_demo",
    project_id: "demo",
    title: "Demo task",
    description: "Task",
    status: "todo",
    priority: "medium",
    comments: [{ comment_id: "comment_demo", body: "Keep this", kind: "comment" }],
  }],
};
const syncSnapshot = normalizeDashboardSnapshot({
  portfolio: syncFixture.portfolio,
  projects: syncFixture.projects.map((project) => project.doc),
  taskDoc: {
    schema_version: "tasks.v1",
    updated_at: "2026-05-25T00:00:00.000Z",
    tasks: structuredClone(syncFixture.tasks),
  },
});
const statusSnapshot = applySnapshotTaskStatus(
  syncSnapshot,
  "task_demo",
  "done",
  { now: new Date("2026-06-18T01:00:00.000Z") },
).snapshot;
assert.equal(statusSnapshot.taskDoc.tasks[0].status, "done");
assert.equal(statusSnapshot.taskDoc.tasks[0].completed_at, "2026-06-18");
assert.equal(statusSnapshot.taskDoc.tasks[0].completed_at_time, "2026-06-18T01:00:00.000Z");
assert.equal(statusSnapshot.taskDoc.updated_at, "2026-06-18T01:00:00.000Z");

const comment = makeTaskComment("task_demo", "Vercel comment", "Vercel dashboard", new Date("2026-06-18T02:00:00.000Z"));
const commentSnapshot = applySnapshotTaskComment(statusSnapshot, "task_demo", comment).snapshot;
assert.equal(commentSnapshot.taskDoc.tasks[0].comments.length, 2);
assert.equal(commentSnapshot.taskDoc.updated_at, "2026-06-18T02:00:00.000Z");

const deletedCommentSnapshot = applySnapshotTaskCommentDelete(commentSnapshot, "task_demo", comment.comment_id, {
  now: new Date("2026-06-18T02:30:00.000Z"),
}).snapshot;
assert.deepEqual(
  deletedCommentSnapshot.taskDoc.tasks[0].comments.map((candidate) => candidate.comment_id),
  ["comment_demo"],
);
assert.equal(deletedCommentSnapshot.taskDoc.updated_at, "2026-06-18T02:30:00.000Z");
await assert.rejects(
  async () => applySnapshotTaskCommentDelete(deletedCommentSnapshot, "task_demo", comment.comment_id),
  /Comment not found/,
);

const createdSnapshot = applySnapshotTaskCreate(commentSnapshot, {
  project_id: "demo",
  title: "Vercel TODO",
  priority: "urgent",
}, {
  now: new Date("2026-06-18T03:00:00.000Z"),
}).snapshot;
assert.equal(createdSnapshot.taskDoc.tasks.at(-1).task_id, "task_demo_vercel_todo_20260618");
assert.equal(createdSnapshot.taskDoc.tasks.at(-1).priority, "urgent");

const firstPlan = buildSyncPlan(syncFixture, {}, {});
assert.equal(firstPlan.events.length, 4);
assert.deepEqual(firstPlan.counts, {
  portfolio_upserted: 1,
  projects_upserted: 1,
  tasks_upserted: 1,
  comments_upserted: 1,
});
const secondPlan = buildSyncPlan(syncFixture, {}, { row_hashes: firstPlan.row_hashes });
assert.equal(secondPlan.events.length, 0);
const changedFixture = structuredClone(syncFixture);
changedFixture.tasks[0].status = "active";
const changedPlan = buildSyncPlan(changedFixture, {}, { row_hashes: firstPlan.row_hashes });
assert.deepEqual(changedPlan.events.map((event) => event.action), ["task_upsert"]);
assert.equal(
  eventHash({ action: "task_upsert", skip_event_log: true, payload: { value: 1 } }),
  eventHash({ action: "task_upsert", skip_event_log: false, payload: { value: 1 } }),
);

console.log("dashboard-state-lib tests passed");
