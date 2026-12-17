// TypeScript 服务经理智能团队 的 PM2 配置（开发/切换用）。
// 默认应用名 smbot，端口 4181/4182/3111。不要用这份配置去抢 4080/4081/4082，
// 也不要 start 它来替代现网 weitsmbot，除非已经完成对拍并明确切换。
// 现网切换必须另设 SMBOT_ALLOW_PROD_PORTS=1、生产端口 4081/4082，以及 SMBOT_CONNECT_GATEWAY=1；不要把这些默认写进本开发配置。
//
// 监听地址：回调 / 管理 API / 后台 UI 三个端口共用 SMBOT_HOST（见 apps/smbot/src/config/ports.ts）。
// 这里默认绑 0.0.0.0，让内网其它设备能用 http://<本机内网 IP>:3111/ 打开后台，本机 127.0.0.1 仍然可用。
// 地址以 ipconfig 为准：WSL 虚拟网卡地址（172.19.x.1 之类）只对本机和 WSL 虚拟机可达，内网其它电脑用不到。
// 代价：非回环绑定下 /mcp/message-push 不注册（见 docs/guides/message-push.md），
// 且 3111 与 4182 都会把后台页面和全部管理 API 暴露到同一网络。需要回环时用 SMBOT_HOST=127.0.0.1 覆盖启动，
// 不要把这里的默认值改回去——现网与本配置保持同一形态，重启后内网访问才不会失效。
module.exports = {
  apps: [
    {
      name: 'smbot',
      script: 'dist/smbot/index.js',
      interpreter: 'node',
      cwd: __dirname,
      env: {
        // 默认 0.0.0.0（局域网可访问）；要回环绑定时在启动命令前加 SMBOT_HOST=127.0.0.1。
        SMBOT_HOST: process.env.SMBOT_HOST || '0.0.0.0',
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
