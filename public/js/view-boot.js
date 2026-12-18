(function () {
  var root = document.documentElement;
  var appMode = false;

  try {
    var params = new URLSearchParams(window.location.search);
    appMode = params.get('app') === '1' || window.location.hash === '#app';
  } catch (_error) {
    appMode = window.location.hash === '#app';
  }

  if (appMode) {
    root.classList.add('ld-boot-console');
    return;
  }

  root.classList.add('ld-landing-mode');

  var seen = false;
  try {
    seen = window.sessionStorage.getItem('ld_seen') === '1';
  } catch (_error) {
    seen = false;
  }

  if (!seen) root.classList.add('ld-boot-preloader');
})();
