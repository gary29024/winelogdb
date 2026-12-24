import type { DatabaseSync } from 'node:sqlite';

/** Makes members friends with the owner: without that they are guests, with limits of their own (guests.test.ts). */
export function befriendOwner(sql: DatabaseSync, ...memberIds: string[]) {
  const add = sql.prepare('INSERT OR IGNORE INTO friendships(user_id,friend_id) VALUES(?,?)');
  for (const id of memberIds) {
    add.run('owner', id);
    add.run(id, 'owner');
  }
}
