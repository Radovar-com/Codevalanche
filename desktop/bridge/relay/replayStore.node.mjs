import {DatabaseSync} from 'node:sqlite';
import {id} from './crypto.mjs';
/** Desktop endpoint metadata only. Caller selects its existing private app
 * state path; no secrets, bridge keys or payload bytes enter this database.
 * Node24 reference (not imported by Worker or Android). One owned store shared
 * by reconnects; SQLite transactions serialize concurrent monotonic saves. */
export class CompanionReplayStore{
 constructor(path){
  if(typeof path!=='string'||!path||path===':memory:')throw Error('replay_persistent_path_required');
  this.db=new DatabaseSync(path);this.db.exec('PRAGMA synchronous=FULL');this.db.exec('PRAGMA journal_mode=WAL');
  this.db.exec('CREATE TABLE IF NOT EXISTS companionCounters (roomId TEXT NOT NULL,deviceId TEXT NOT NULL,epoch INTEGER NOT NULL,direction TEXT NOT NULL,sequence INTEGER NOT NULL,PRIMARY KEY(roomId,deviceId,epoch,direction))');
 }
 validate(roomId,deviceId,epoch,direction){if(!id(roomId)||!id(deviceId)||!Number.isSafeInteger(epoch)||epoch<1||!['phone_to_desktop','desktop_to_phone'].includes(direction))throw Error('replay_counter_invalid');}
 load(roomId,deviceId,epoch,direction){this.validate(roomId,deviceId,epoch,direction);return this.db.prepare('SELECT sequence FROM companionCounters WHERE roomId=? AND deviceId=? AND epoch=? AND direction=?').get(roomId,deviceId,epoch,direction)?.sequence??0;}
 save(roomId,deviceId,epoch,direction,sequence){
  this.validate(roomId,deviceId,epoch,direction);if(!Number.isSafeInteger(sequence)||sequence<1)throw Error('replay_counter_invalid');
  this.db.exec('BEGIN IMMEDIATE');try{if(sequence<=this.load(roomId,deviceId,epoch,direction))throw Error('replay_counter_regression');this.db.prepare('INSERT OR REPLACE INTO companionCounters VALUES (?,?,?,?,?)').run(roomId,deviceId,epoch,direction,sequence);this.db.exec('COMMIT');}catch(e){this.db.exec('ROLLBACK');throw e;}
 }
 close(){this.db.close();}
}
