import type { DatabaseSync } from 'node:sqlite';
import { createTraces } from './traces.ts';

/** Удаляет всё, что сервер знает об игроке. Вызывается после создания остальных таблиц */
export const createPlayerRemoval = (db: DatabaseSync, traces = createTraces(db)) => {
  const lastWeek = db.prepare('SELECT week, max(number) AS n FROM contest_attempts WHERE player_id = ? GROUP BY week ORDER BY week DESC LIMIT 1');
  const lastSpin = db.prepare('SELECT max(day) AS day FROM wheel WHERE player_id = ?');
  const statements = [
    'DELETE FROM saves WHERE player_id = ?',
    'DELETE FROM fairness WHERE player_id = ?',
    'DELETE FROM dev_saves WHERE player_id = ?',
    'DELETE FROM beta_testers WHERE player_id = ?',
    'DELETE FROM allowance WHERE player_id = ?',
    'DELETE FROM visits WHERE player_id = ?',
    'DELETE FROM reminders WHERE player_id = ?',
    'DELETE FROM storm_reminders WHERE player_id = ?',
    'DELETE FROM subscribers WHERE player_id = ?',
    'DELETE FROM contest_attempts WHERE player_id = ?',
    'DELETE FROM hidden_names WHERE player_id = ?',
    'DELETE FROM tokens WHERE player_id = ?',
    'DELETE FROM market_lots WHERE seller_id = ?',
    'UPDATE market_lots SET buyer_id = NULL WHERE buyer_id = ?',
    'DELETE FROM market_reports WHERE player_id = ?',
    'DELETE FROM market_testers WHERE player_id = ?',
    'DELETE FROM market_worth WHERE player_id = ?',
    'DELETE FROM wheel WHERE player_id = ?',
    'DELETE FROM journal WHERE player_id = ?',
    'DELETE FROM storage WHERE owner_id = ?',
    'DELETE FROM deliveries WHERE player_id = ?',
    // Код снова свободен: иначе один игрок потратил бы его за всех, удаляя данные раз за разом
    'UPDATE codes SET used = max(0, used - 1) WHERE id IN (SELECT code_id FROM code_uses WHERE player_id = ?)',
    'DELETE FROM code_uses WHERE player_id = ?',
    'DELETE FROM friendships WHERE ? IN (inviter_id, friend_id)',
    // Вторая сторона получит свои монеты за помощь, но уже без ссылки на игрока
    'UPDATE helps SET host_id = -id WHERE host_id = ?',
    'UPDATE helps SET guest_id = -id WHERE guest_id = ?',
    'DELETE FROM helps WHERE guest_id < 0 AND host_id < 0 AND ? > 0',
    'DELETE FROM tips WHERE ? IN (guest_id, host_id)',
    'DELETE FROM gifts WHERE player_id = ?',
    // Подарок пригласившему остаётся, но без ссылки на игрока. Иначе его можно было бы получать снова и снова
    'UPDATE gifts SET friend_id = -id WHERE friend_id = ?',
    'DELETE FROM players WHERE player_id = ?',
  ].map((sql) => db.prepare(sql));

  return (playerId: number) => {
    db.exec('BEGIN');
    try {
      const contest = lastWeek.get(playerId);
      const spin = lastSpin.get(playerId)!;
      traces.leave(playerId, { week: contest ? Number(contest.week) : null, attempts: Number(contest?.n ?? 0), wheelDay: spin.day === null ? null : Number(spin.day) });
      for (const statement of statements) statement.run(playerId);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
};
