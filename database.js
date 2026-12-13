export function database(db) {
  const run = async (sql, ...args) => (await db.prepare(sql).bind(...args).run()).meta.changes > 0;
  return {
    cleanup: time => run("DELETE FROM rooms WHERE expires <= ?", time),
    insert: (code,room,expires) => run("INSERT OR IGNORE INTO rooms(code,state,expires) VALUES(?,?,?)",code,JSON.stringify(room),expires),
    read: code => db.prepare("SELECT state, revision, expires FROM rooms WHERE code = ?").bind(code).first(),
    write: (code,revision,room,expires) => run("UPDATE rooms SET state=?, expires=?, revision=revision+1 WHERE code=? AND revision=?",JSON.stringify(room),expires,code,revision)
  };
}
