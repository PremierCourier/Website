// Reviews reel: pause/play button and the "Read full review" dialog.
// The drift itself is a CSS animation; hover, focus, [data-paused], and [data-open] stop it.
(() => {
  for (const reel of document.querySelectorAll('[data-reel]')) {
    const pause = reel.querySelector('.reel__pause');
    const dialog = reel.querySelector('.reel__dialog');
    const body = reel.querySelector('.reel__dialog-body');

    pause?.addEventListener('click', () => {
      const paused = reel.toggleAttribute('data-paused');
      pause.setAttribute('aria-pressed', String(paused));
      pause.setAttribute('aria-label', paused ? 'Play the reviews' : 'Pause the reviews');
    });

    if (!dialog || !body || typeof dialog.showModal !== 'function') {
      // No <dialog> support: show long reviews in full instead of offering a button that does nothing.
      for (const card of reel.querySelectorAll('.rc.is-long')) card.classList.remove('is-long');
      for (const more of reel.querySelectorAll('.rc__more')) more.remove();
      continue;
    }

    let opener = null;
    reel.addEventListener('click', (event) => {
      const more = event.target.closest('.rc__more');
      const card = more?.closest('.rc');
      if (!card || card.hasAttribute('data-clone')) return;
      body.replaceChildren(
        ...['.rc__stars', '.rc__quote', '.rc__who'].flatMap((sel) => {
          const node = card.querySelector(sel);
          return node ? [node.cloneNode(true)] : [];
        }),
      );
      const name = card.querySelector('.rc__name')?.textContent.trim();
      dialog.setAttribute('aria-label', name ? `Review from ${name}` : 'Review');
      opener = more;
      reel.setAttribute('data-open', '');
      dialog.showModal();
    });

    dialog.addEventListener('close', () => {
      reel.removeAttribute('data-open');
      body.replaceChildren();
      opener?.focus({ preventScroll: true });
      opener = null;
    });

    // A click on the backdrop (outside the dialog box) closes it.
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      const outside = event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
      if (outside) dialog.close();
    });
  }
})();
