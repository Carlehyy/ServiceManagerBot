// Python 版 PM2 配置，仅作 TypeScript 现网出问题后的回退，不再作为主运行入口。
// ecosystem.config.js —— 服务经理Bot PM2 无窗托管配置
//
// 本文件只描述托管方式，启动由运维执行：
//   pm2 start ecosystem.config.js          # 常驻托管（首次）
//   pm2 save && pm2 startup                # 开机自启（另行配置）
// 日常运维：pm2 status | pm2 logs weitsmbot | pm2 restart weitsmbot | pm2 stop weitsmbot
//
// 无窗链条（三段均已实证）：
//   1. pm2 守护进程：CLI 以 detached + windowsHide 拉起（Client.js launchDaemon），无窗；
//   2. 本应用（python earobot.py）：fork 模式 spawn，windowsHide 默认 true（God/ForkMode.js），无窗；
//   3. earobot 拉起的 WeLinkBot.exe：gateway.py 以 CREATE_NO_WINDOW 拉起——exe 自身
//      及其内部子进程链继承不可见控制台，不触发 Win11 默认终端（WindowsTerminal
//      -Embedding）委托弹窗（原 DETACHED_PROCESS 曾致此弹窗，已修复）。
module.exports = {
  apps: [
    {
      name: 'weitsmbot',
      // script 直接用 python.exe 绝对路径，earobot.py 作为参数传入（cwd=项目根，
      // 相对参数按 cwd 解析）。
      // interpreter 必须显式 'none'：不写时 pm2 默认拿 node 当解释器跑 script
      // （此处靠 PE 二进制探测兜底才不至出错），显式声明更稳、更自解释。
      script: 'D:\\Program Files\\python.exe',
      args: ['earobot.py'],
      interpreter: 'none',
      cwd: 'D:\\h00914276\\个人项目\\ServiceManagerBot',
      env: {
        // pm2 经管道收集 stdout/stderr，关掉 Python 缓冲保证日志实时落盘
        PYTHONUNBUFFERED: '1'
      },
      // 日志收纳进项目 logs/ 运行时目录（.gitignore 已忽略 logs/）。
      // 相对路径按 app cwd 解析；这里用绝对路径，避免歧义。
      out_file: 'D:\\h00914276\\个人项目\\ServiceManagerBot\\logs\\pm-out.log',
      error_file: 'D:\\h00914276\\个人项目\\ServiceManagerBot\\logs\\pm-err.log',
      time: true,                  // 日志行加时间戳
      autorestart: true,           // 进程退出（含异常）自动拉起
      windowsHide: true,           // 子进程不弹控制台窗口（fork 模式默认即 true，显式声明）
      min_uptime: '20s',           // 存活不足 20s 记一次启动失败
      max_restarts: 10,           // 连续启动失败上限，防配置错误时无限重启刷屏
      restart_delay: 3000,        // 重启前等 3s，给 WeLinkBot 的 4080 端口释放留时间
      max_memory_restart: '500M'   // RSS 超 500M 自动重启（兜底防内存缓慢泄漏）
    }
  ]
};
