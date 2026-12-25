'use strict';
(() => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  const reel = document.getElementById('sfMotionReel');
  const canvas = document.getElementById('sfMotionCanvas');
  const connectSlides = [...document.querySelectorAll('.connect-slide')];
  let connectIndex = 0;
  let connectTimer = 0;
  let raf = 0;

  function playReel() {
    if (!reel || reduce.matches) {
      if (reel) reel.pause();
      return;
    }
    const attempt = reel.play();
    if (attempt && typeof attempt.catch === 'function') attempt.catch(() => {});
  }

  function drawCanvas(time) {
    if (!canvas || reduce.matches) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const width = canvas.width = Math.max(1, Math.floor(window.innerWidth * 0.6));
    const height = canvas.height = Math.max(1, Math.floor(window.innerHeight * 0.6));
    ctx.clearRect(0, 0, width, height);
    const t = time / 1000;
    const glow = ctx.createRadialGradient(
      width * (0.28 + Math.sin(t / 7) * 0.08),
      height * (0.22 + Math.cos(t / 9) * 0.06),
      20,
      width * 0.35,
      height * 0.3,
      width * 0.55
    );
    glow.addColorStop(0, 'rgba(201, 132, 58, 0.22)');
    glow.addColorStop(1, 'rgba(20, 16, 12, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = 'rgba(243, 236, 227, 0.035)';
    for (let i = 0; i < 42; i++) {
      const x = (Math.sin(t * 0.17 + i * 1.7) * 0.5 + 0.5) * width;
      const y = ((t * 12 + i * 37) % (height + 40)) - 20;
      ctx.fillRect(x, y, 1.2, 18 + (i % 5) * 6);
    }
    raf = requestAnimationFrame(drawCanvas);
  }

  function stepConnect() {
    if (connectSlides.length < 2 || document.hidden) return;
    connectSlides[connectIndex].classList.remove('is-active');
    connectIndex = (connectIndex + 1) % connectSlides.length;
    connectSlides[connectIndex].classList.add('is-active');
  }

  function start() {
    playReel();
    if (!reduce.matches) {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(drawCanvas);
      if (!connectTimer && connectSlides.length) connectTimer = setInterval(stepConnect, 5200);
    }
  }

  function stop() {
    if (reel) reel.pause();
    cancelAnimationFrame(raf);
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stop();
    else start();
  });
  reduce.addEventListener?.('change', () => {
    stop();
    start();
  });
  window.addEventListener('pointermove', event => {
    if (reduce.matches) return;
    document.documentElement.style.setProperty('--sf-mx', `${(event.clientX / window.innerWidth - 0.5) * 18}px`);
    document.documentElement.style.setProperty('--sf-my', `${(event.clientY / window.innerHeight - 0.5) * 12}px`);
  }, { passive: true });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
