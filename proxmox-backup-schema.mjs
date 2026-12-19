// Approved v2 DDL. Version is set only after validation in the committing transaction.
export const taskRunSchema = `CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('backup', 'restore')),
    target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE RESTRICT,
    execution_uid INTEGER CHECK (execution_uid BETWEEN 0 AND 4294967294),
    config TEXT NOT NULL CHECK (json_valid(config) AND json_type(config) = 'object'),
    schedule TEXT CHECK (
        schedule IS NULL OR (
            json_valid(schedule) AND json_type(schedule) = 'object'
            AND COALESCE(json_type(schedule, '$.enabled') IN ('true', 'false'), 0)
        )
    ),
    execution TEXT NOT NULL DEFAULT '{"timeoutSeconds":1800,"overlapPolicy":"skip"}'
        CHECK (
            json_valid(execution) AND json_type(execution) = 'object'
            AND COALESCE(json_type(execution, '$.timeoutSeconds') IN ('integer', 'real'), 0)
            AND COALESCE(json_extract(execution, '$.timeoutSeconds') > 0, 0)
            AND COALESCE(json_extract(execution, '$.overlapPolicy') IN ('skip', 'replace'), 0)
        ),
    revision INTEGER NOT NULL CHECK (revision > 0),
    execution_revision INTEGER NOT NULL CHECK (execution_revision > 0),
    schedule_revision INTEGER NOT NULL DEFAULT 1 CHECK (schedule_revision > 0),
    schedule_checkpoint TEXT CHECK (
        schedule_checkpoint IS NULL OR (
            json_valid(schedule_checkpoint) AND json_type(schedule_checkpoint) = 'object'
        )
    ),
    CHECK (type = 'backup' OR schedule IS NULL)
);

CREATE TABLE runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('backup', 'restore')),
    trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'schedule', 'system')),
    state TEXT NOT NULL CHECK (state IN (
        'queued', 'running', 'stopping', 'succeeded', 'failed', 'interrupted',
        'skipped', 'cancelled', 'timed_out', 'expired'
    )),
    request_seq INTEGER UNIQUE CHECK (request_seq > 0),
    trigger_key TEXT UNIQUE,
    triggered_by_uid INTEGER CHECK (triggered_by_uid BETWEEN 0 AND 4294967294),
    execution_uid INTEGER CHECK (execution_uid BETWEEN 0 AND 4294967294),
    requested_at TEXT,
    scheduled_at TEXT,
    triggered_at TEXT,
    next_scheduled_at TEXT,
    deadline_at TEXT,
    started_at TEXT,
    finished_at TEXT,
    configuration_key TEXT,
    previous_run_id TEXT,
    record_origin TEXT NOT NULL DEFAULT 'native' CHECK (record_origin IN ('native', 'legacy')),
    body TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
    CHECK (record_origin = 'legacy' OR trigger IN ('manual', 'schedule')),
    CHECK (record_origin = 'legacy' OR (
        request_seq IS NOT NULL AND requested_at IS NOT NULL AND deadline_at IS NOT NULL
    )),
    CHECK (record_origin = 'legacy' OR trigger = 'manual' OR (
        trigger_key IS NOT NULL AND scheduled_at IS NOT NULL
        AND triggered_at IS NOT NULL AND next_scheduled_at IS NOT NULL
    ))
);

CREATE INDEX tasks_enabled_schedule
    ON tasks(type, json_extract(schedule, '$.enabled'));
CREATE INDEX runs_task_time
    ON runs(task_id, COALESCE(requested_at, started_at) DESC, id DESC);
CREATE INDEX runs_schedule_fifo
    ON runs(request_seq) WHERE trigger = 'schedule' AND state = 'queued';
CREATE UNIQUE INDEX runs_one_live_process_per_task
    ON runs(task_id) WHERE state IN ('running', 'stopping');
CREATE UNIQUE INDEX runs_one_waiting_request_per_task
    ON runs(task_id) WHERE state = 'queued';

-- 旧恢复记录保留原 backup Task；仅迁移器允许产生 legacy 标识。
-- 这些守卫不替代服务层对 legacy 字段、config 和生命周期的校验。
CREATE TRIGGER runs_native_kind_insert
BEFORE INSERT ON runs
WHEN NEW.record_origin = 'native' AND NEW.kind <> (
    SELECT type FROM tasks WHERE id = NEW.task_id
)
BEGIN
    SELECT RAISE(ABORT, 'run_task_type_mismatch');
END;

CREATE TRIGGER runs_native_kind_update
BEFORE UPDATE OF task_id, kind, record_origin ON runs
WHEN NEW.record_origin = 'native' AND NEW.kind <> (
    SELECT type FROM tasks WHERE id = NEW.task_id
)
BEGIN
    SELECT RAISE(ABORT, 'run_task_type_mismatch');
END;

CREATE TRIGGER tasks_type_immutable
BEFORE UPDATE OF type ON tasks
WHEN NEW.type <> OLD.type
BEGIN
    SELECT RAISE(ABORT, 'task_type_immutable');
END;

`;
export const schema = `CREATE TABLE targets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    connection TEXT NOT NULL,
    secret TEXT,
    revision INTEGER NOT NULL CHECK (revision > 0),
    execution_revision INTEGER NOT NULL CHECK (execution_revision > 0)
);

CREATE TABLE metadata (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
INSERT INTO metadata VALUES ('migration_pending', 1);
INSERT INTO metadata VALUES ('scheduled_concurrency', 2);
INSERT INTO metadata VALUES ('run_sequence', 0);

${taskRunSchema}`;

export const runColumns = ['id', 'task_id', 'kind', 'trigger', 'state', 'request_seq', 'trigger_key', 'triggered_by_uid', 'execution_uid', 'requested_at', 'scheduled_at', 'triggered_at', 'next_scheduled_at', 'deadline_at', 'started_at', 'finished_at', 'configuration_key', 'previous_run_id', 'record_origin', 'body'];
const runKeys = ['id', 'taskId', 'kind', 'trigger', 'state', 'requestSeq', 'triggerKey', 'triggeredByUid', 'executionUid', 'requestedAt', 'scheduledAt', 'triggeredAt', 'nextScheduledAt', 'deadlineAt', 'startedAt', 'finishedAt', 'configurationKey', 'previousRunId', 'recordOrigin'];
export function writeRun(database,r){
 const values=runKeys.map(key=>r[key]??null);
 database.prepare(`INSERT INTO runs(${runColumns.join(',')}) VALUES(${runColumns.map(()=>'?').join(',')}) ON CONFLICT(id) DO UPDATE SET ${runColumns.slice(1).map(key=>`${key}=excluded.${key}`).join(',')}`).run(...values,JSON.stringify(r));
}
