'use strict';
// Avatar candidate filter tests (v1.3.3 strict rules).
// Run: node publish/check-avatar.js
const { scoreAvatarCandidate, pickAvatarCandidate } = require('../src/lib/features');

let failed = 0;
function expect(name, cond) {
  console.log(`${cond ? 'ok' : 'FAIL'}  ${name}`);
  if (!cond) failed += 1;
}
const base = {
  width: 36, height: 36, x: 20, y: 20, viewportW: 1280, viewportH: 800,
  alt: '', className: '', ariaLabel: '', parentLabel: '', radiusRatio: 0,
  context: 'nav', inMain: false,
};

// The two wrong grabs from the user screenshot must be rejected.
expect('MD file icon in message area rejected',
  scoreAvatarCandidate({ ...base, context: 'page', inMain: true, x: 500, y: 400,
    src: 'https://muse.ai/assets/file-md.png', alt: 'document' }) === -1);
expect('calendar icon in message area rejected',
  scoreAvatarCandidate({ ...base, context: 'page', inMain: true, x: 500, y: 400,
    src: 'https://muse.ai/assets/calendar-4.png', alt: 'calendar' }) === -1);
expect('calendar icon even in nav rejected (negative keyword)',
  scoreAvatarCandidate({ ...base, src: 'https://muse.ai/assets/calendar.png' }) === -1);
expect('file icon even in sidebar rejected (negative keyword)',
  scoreAvatarCandidate({ ...base, context: 'sidebar', y: 700,
    src: 'https://muse.ai/assets/file-icon.png' }) === -1);
expect('svg icon rejected',
  scoreAvatarCandidate({ ...base, src: 'https://muse.ai/assets/avatar.svg',
    radiusRatio: 0.5 }) === -1);
expect('plain nav bitmap, no other signal, rejected (single signal)',
  scoreAvatarCandidate({ ...base, x: 600, y: 300,
    src: 'https://muse.ai/assets/photo.png' }) === -1);
expect('oversized image rejected',
  scoreAvatarCandidate({ ...base, width: 200, height: 200, radiusRatio: 0.5,
    src: 'https://muse.ai/avatar/big.png' }) === -1);
expect('non-square banner rejected',
  scoreAvatarCandidate({ ...base, width: 96, height: 32, radiusRatio: 0.5,
    src: 'https://muse.ai/avatar/banner.png' }) === -1);

// Real avatars must pass.
expect('top-right circular avatar passes',
  scoreAvatarCandidate({ ...base, x: 1210, y: 14, context: 'header',
    radiusRatio: 0.5, src: 'https://cdn.muse.ai/u/123.png' }) > 0);
expect('bottom-left sidebar avatar with keyword passes',
  scoreAvatarCandidate({ ...base, x: 24, y: 730, context: 'sidebar',
    src: 'https://cdn.muse.ai/avatar/123.png' }) > 0);
expect('avatar alt + account parent label passes',
  scoreAvatarCandidate({ ...base, x: 600, y: 300, alt: 'avatar',
    parentLabel: '账号设置', src: 'https://cdn.muse.ai/u/123.png' }) > 0);

// Picker chooses the avatar over chrome clutter, or nothing.
const picked = pickAvatarCandidate([
  { ...base, src: 'https://muse.ai/assets/calendar.png' },
  { ...base, x: 1210, y: 14, context: 'header', radiusRatio: 0.5,
    src: 'https://cdn.muse.ai/avatar/me.png' },
]);
expect('picker selects the real avatar',
  !!picked && picked.src.includes('/avatar/me.png'));
expect('picker returns null when only clutter',
  pickAvatarCandidate([{ ...base, src: 'https://muse.ai/assets/logo.png' }]) === null);

if (failed) { console.error(`${failed} test(s) failed`); process.exit(1); }
console.log('avatar filter: all tests passed');
