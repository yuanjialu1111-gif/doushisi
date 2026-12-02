(function () {
  'use strict';
  try {
    if (!window.cc) throw new Error('Cocos 2.4.7 runtime is missing.');
    cc.ENGINE_VERSION = '2.4.7';
    window.Standalone.isolateStorage();
    // 手机浏览器（iPhone Safari 等）竖着拿时由引擎把画面转成横屏；原生包不走这里。
    if (window._CCSettings && !window._CCSettings.orientation) window._CCSettings.orientation = 'landscape';
    window.boot();
  } catch (error) {
    console.error(error);
    var label = document.getElementById('boot-error');
    label.hidden = false;
    label.textContent = '启动失败，请检查安装资源。';
  }
}());
