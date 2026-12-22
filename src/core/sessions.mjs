export function getSession(db, adminId) {
  return db.get('SELECT * FROM admin_sessions WHERE admin_id = ?', adminId) || null;
}

export function setSession(db, adminId, state, data = null, now = Date.now()) {
  db.run(
    `INSERT INTO admin_sessions (admin_id, state, data, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(admin_id) DO UPDATE SET state = excluded.state, data = excluded.data, updated_at = excluded.updated_at`,
    adminId,
    state,
    data ? JSON.stringify(data) : null,
    now,
  );
}

export function clearSession(db, adminId) {
  db.run('DELETE FROM admin_sessions WHERE admin_id = ?', adminId);
}
