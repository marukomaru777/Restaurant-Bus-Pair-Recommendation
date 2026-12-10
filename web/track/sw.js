// 手機版 Chrome 要有 service worker 才能跳通知；點通知就回到追蹤頁。
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then((list) => {
    const page = list.find((c) => c.url.includes("/track/"));
    return page ? page.focus() : self.clients.openWindow("./");
  }));
});
