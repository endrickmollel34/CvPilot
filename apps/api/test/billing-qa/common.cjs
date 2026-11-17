// Explicit isolated target. Never load .env, the application data-source, or AppModule.
require('reflect-metadata');
const { DataSource } = require('typeorm');
const path = require('node:path');
const fs = require('node:fs');
const dist = path.resolve(__dirname, '../../dist');
const database = 'cvpilot_billing_qa_20261117';
const entities = fs
  .readdirSync(path.join(dist, 'entities'))
  .filter((file) => file.endsWith('.entity.js'))
  .flatMap((file) => Object.values(require(path.join(dist, 'entities', file))));
function source() {
  return new DataSource({
    type: 'postgres',
    host: '127.0.0.1',
    port: 55467,
    username: 'cvpilot_billing_qa',
    database,
    entities,
    migrations: [path.join(dist, 'migrations/*.js')],
    synchronize: false,
    logging: false,
  });
}
async function connect() {
  const db = await source().initialize();
  const [target] = await db.query(
    'SELECT current_database() AS db, current_user AS role, inet_server_port() AS port',
  );
  if (target.db !== database || target.role !== 'cvpilot_billing_qa' || target.port !== 5432) {
    await db.destroy();
    throw new Error('QA database identity mismatch');
  }
  return db;
}
module.exports = { connect, dist, database };
