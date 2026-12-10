'use strict';
/**
 * PM2 process file for a VPS deployment (see README.md, "Deploy on an Ubuntu VPS").
 * Exactly one instance: SQLite and the new-order notifications assume a single process.
 * Secrets live in /home/freshcut/app/.env (chmod 600), read by Node's --env-file flag.
 */
module.exports = {
  apps: [
    {
      name: 'freshcut',
      cwd: __dirname,
      script: 'src/server.js',
      node_args: '--env-file-if-exists=.env',
      exec_mode: 'fork',
      instances: 1,
      autorestart: true,
      max_memory_restart: '300M',
      // Longer than the app's own 10 s graceful-shutdown window.
      kill_timeout: 12000,
      time: true,
      env: { NODE_ENV: 'production' },
    },
  ],
};
