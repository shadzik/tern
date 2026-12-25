/**
 * The only script on Tern's pages. Browsers hand out passkeys to scripts alone, so the pages that need one load this file;
 * all others go without. It asks the browser, puts the answer into the form and sends it. What the page says stays in the
 * page, in the visitor's language: the script only shows the line whose `data-say` fits.
 */
export const PASSKEY_SCRIPT = `'use strict';
(() => {
  const form = document.querySelector('form[data-passkey]');
  if (!form) return;
  const asked = JSON.parse(form.dataset.options);
  const button = form.querySelector('button');
  const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const text = (b) => btoa(Array.from(new Uint8Array(b), (n) => String.fromCharCode(n)).join('')).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
  const say = (what) => { for (const line of form.querySelectorAll('[data-say]')) line.hidden = line.dataset.say !== what; };
  const send = (id, answer, names) => {
    const fields = { id };
    for (const name of names) if (answer[name]) fields[name] = text(answer[name]);
    form.elements.namedItem('credential').value = JSON.stringify(fields);
    form.submit();
  };

  if (!window.PublicKeyCredential || !navigator.credentials) return say('unsupported');

  let since = Date.now();
  // Going back can show a page the way it was left, with a challenge that is used up.
  const onReturn = (then) => addEventListener('pageshow', (event) => { if (event.persisted) then(); });

  if (form.dataset.passkey === 'create') {
    onReturn(() => location.replace(form.querySelector('a').href));
    button.hidden = false;
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      // The device would keep a passkey that the server then refuses.
      if (Date.now() - since > 240000) return say('late');
      button.disabled = true;
      say('');
      try {
        const made = await navigator.credentials.create({ publicKey: {
          ...asked,
          challenge: bytes(asked.challenge),
          user: { ...asked.user, id: bytes(asked.user.id) },
          excludeCredentials: asked.excludeCredentials.map((c) => ({ ...c, id: bytes(c.id) })),
        } });
        send(made.id, made.response, ['clientDataJSON', 'attestationObject']);
      } catch (err) {
        button.disabled = false;
        say(err.name === 'InvalidStateError' ? 'exists' : 'failed');
      }
    });
    return;
  }

  // Signing in. Besides the button, the browser can offer passkeys in the field for the email address. For that, it gets
  // asked right away and answers whenever somebody picks one.
  let current;
  let busy = false;
  // Browsers that know this function also know such offers. What it answers doesn't count: Safari can say no and offer them
  // all the same. A browser that really can't refuses without a word.
  const canOffer = 'isConditionalMediationAvailable' in PublicKeyCredential;
  const ask = async (offer) => {
    if (current) current.abort();
    const own = current = new AbortController();
    try {
      const picked = await navigator.credentials.get({ signal: own.signal, publicKey: { ...asked, challenge: bytes(asked.challenge) }, ...(offer ? { mediation: 'conditional' } : {}) });
      busy = true;
      send(picked.id, picked.response, ['clientDataJSON', 'authenticatorData', 'signature', 'userHandle']);
    } catch (err) {
      if (own.signal.aborted || offer) return;
      busy = false;
      say('failed');
      if (canOffer) ask(true);
    }
  };
  form.hidden = false;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    say('');
    ask(false);
  });
  if (canOffer) ask(true);

  // An answer only counts for a while after the page was opened, so a page that stays open gets something new to sign.
  const renew = async () => {
    if (busy || document.hidden || Date.now() - since < 480000) return;
    since = Date.now();
    try {
      const r = await fetch('/login/passkey/challenge');
      if (!r.ok) return;
      const { challenge } = await r.json();
      if (busy) return;
      asked.challenge = challenge;
      if (canOffer) ask(true);
    } catch {}
  };
  setInterval(renew, 60000);
  document.addEventListener('visibilitychange', renew);
  onReturn(() => {
    busy = false;
    since = 0;
    renew();
  });
})();
`;
