// TypeScript 服务经理Bot 的 PM2 配置（开发/切换用）。
// 默认应用名 smbot，端口 4181/4182/3111。不要用这份配置去抢 4080/4081/4082，
// 也不要 start 它来替代现网 weitsmbot，除非已经完成对拍并明确切换。
// 现网切换必须另设 SMBOT_ALLOW_PROD_PORTS=1、生产端口 4081/4082，以及 SMBOT_CONNECT_GATEWAY=1；不要把这些默认写进本开发配置。
module.exports = {
  apps: [
    {
      name: 'smbot',
      script: 'dist/smbot/index.js',
      interpreter: 'node',
      cwd: __dirname,
      env: {
        SMBOT_HOST: '127.0.0.1',
        SMBOT_CALLBACK_PORT: '4181',
        SMBOT_ADMIN_PORT: '4182',
        SMBOT_UI_PORT: '3111',
        SMBOT_CONNECT_GATEWAY: '0',
        SMBOT_PM2_APP: 'smbot',
      },
      out_file: 'logs/smbot-out.log',
      error_file: 'logs/smbot-err.log',
      time: true,
      autorestart: true,
      windowsHide: true,
      min_uptime: '20s',
      max_restarts: 10,
      restart_delay: 3000,
      max_memory_restart: '500M',
    },
  ],
}
