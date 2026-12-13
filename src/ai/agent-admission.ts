import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

// All API replicas and Graph schedulers serialize only the count-and-admit
// transaction. No network/model call is made while holding this row lock.
export async function lockAdmission(manager: EntityManager) {
  const [lock] = await manager.query('SELECT id FROM agent_admission_lock WHERE id=1 FOR UPDATE');
  if (!lock) throw new ServiceUnavailableException('任务并发控制未初始化，请检查数据库迁移');
}

export async function checkRequestRate(manager: EntityManager, user: string, space: string) {
  const [rate] = await manager.query(
    `SELECT COUNT(*) AS total FROM agent_runs WHERE user_id=? AND space_id=?
     AND created_at>DATE_SUB(UTC_TIMESTAMP(6),INTERVAL 1 MINUTE)`, [user, space]);
  if (Number(rate.total) >= 10) throw admissionLimit();
}

export function admissionLimit() {
  return new HttpException({
    code: 'AGENT_RATE_LIMIT', message: '已有任务执行中或达到每分钟任务限额', retry_after: 60,
  }, 429);
}

export const activeLease = "lease_expires_at>UTC_TIMESTAMP(6) AND completed_at IS NULL";
