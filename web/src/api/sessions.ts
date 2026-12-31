/**
 * Sessions API 封装（会话迁移）
 * =============================================
 * 对齐 server/src/workers/session-migration.controller.ts：
 * - POST /sessions/:id/migrate-worker — 手动迁移会话到目标 worker（workers.edit）
 * - GET  /sessions/:id/migrations     — 会话最近 20 条迁移记录（workers.view）
 */
import { api } from "@/lib/api";

export type SessionMigrationReason =
  | "disabled"
  | "not_opencode"
  | "source_offline"
  | "no_instance_ref"
  | "same_worker"
  | "locked"
  | "busy"
  | "pending_questions"
  | "export_failed"
  | "import_failed"
  | "bind_failed"
  | "degraded";

export interface MigrateWorkerResult {
  migrated: boolean;
  reason?: SessionMigrationReason;
  sessionId: string;
  sourceWorkerId: string;
  targetWorkerId: string;
  instanceRef?: string;
  migrationId?: string;
  error?: string;
}

export interface SessionMigrationDto {
  id: string;
  sessionId: string;
  status: "pending" | "completed" | "failed" | "degraded" | string;
  trigger: "preference" | "offline" | "manual" | string;
  oldWorkerId: string | null;
  newWorkerId: string | null;
  instanceRef?: string | null;
  error?: string | null;
  createdAt: string;
  finishedAt?: string | null;
}

export const sessionsApi = {
  migrateWorker(id: string, workerId: string): Promise<MigrateWorkerResult> {
    return api.post<MigrateWorkerResult>(`/sessions/${id}/migrate-worker`, {
      workerId,
    });
  },
  listMigrations(id: string): Promise<{ items: SessionMigrationDto[] }> {
    return api.get<{ items: SessionMigrationDto[] }>(`/sessions/${id}/migrations`);
  },
};
