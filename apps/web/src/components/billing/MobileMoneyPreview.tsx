'use client';

import { useCallback, useEffect, useState } from 'react';

const passes = [
  { days: 7, amount: 2000 },
  { days: 30, amount: 5000 },
];
const wallets = {
  MPESA: 'M-Pesa',
  MIXX_BY_YAS: 'Mixx by Yas (Tigo Pesa)',
  AIRTEL_MONEY: 'Airtel Money',
  HALOPESA: 'HaloPesa',
};
type Wallet = keyof typeof wallets;
const outcomes = {
  approved: 'Simulated approval. No money moved or Pro access was granted.',
  declined: 'Simulated decline. You can change wallets and try again.',
  timeout: 'Status unknown. Check payment status before trying again to avoid paying twice.',
  refunded: 'Simulated refund confirmed. Your test account is back on Free.',
  reversed: 'Simulated reversal confirmed. Your test account is back on Free.',
};
type Step = 'choose' | 'review' | 'pending' | keyof typeof outcomes;
const action = 'w-full rounded-xl bg-indigo-600 p-3 font-semibold text-white hover:bg-indigo-700';
const option =
  'flex cursor-pointer items-center gap-3 rounded-xl border p-3 has-[:checked]:border-indigo-600 has-[:checked]:bg-indigo-50';

export default function MobileMoneyPreview({ connected = false }: { connected?: boolean } = {}) {
  const [pass, setPass] = useState(passes[0]!);
  const [wallet, setWallet] = useState<Wallet>('MPESA');
  const [phone, setPhone] = useState('0700 000 000');
  const [error, setError] = useState(false);
  const [step, setStep] = useState<Step>('choose');
  const [busy, setBusy] = useState(connected);
  const [unavailable, setUnavailable] = useState(false);
  const [account, setAccount] = useState<{ id?: string; plan: string; end?: string }>({
    plan: 'free',
  });
  const request = useCallback(
    async (command: string, details?: { id?: string; pass?: string; method?: Wallet }) => {
      setBusy(true);
      try {
        const response = await fetch('/simulation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ command, ...details }),
          signal: AbortSignal.timeout(12000),
        });
        if (!response.ok) throw Error();
        const snapshot = await response.json();
        setAccount(snapshot);
        setStep(snapshot.step);
        if (snapshot.id) {
          setPass(passes[snapshot.pass === 'week' ? 0 : 1]!);
          setWallet(snapshot.method);
        }
        setUnavailable(false);
      } catch {
        setUnavailable(true);
      } finally {
        setBusy(false);
      }
    },
    [],
  );
  useEffect(() => {
    if (connected) void request('status');
  }, [connected, request]);
  function advance(next: Step) {
    if (!connected) return setStep(next);
    if (next === 'pending')
      void request('begin', { pass: pass.days === 7 ? 'week' : 'month', method: wallet });
    else void request(next, { id: account.id });
  }
  const digits = phone.replace(/[\s()-]/g, '');
  const total = 'TZS ' + pass.amount.toLocaleString('en-US');
  const selecting = step === 'choose';
  return (
    <main className="min-h-screen bg-slate-50 px-4 py-6 text-slate-900">
      <div className="mx-auto max-w-xl">
        <header className="mb-5 flex items-center justify-between">
          <strong className="text-xl tracking-tight text-indigo-700">CVPilot</strong>
          <span className="rounded-full bg-amber-100 px-3 py-1 text-xs font-bold text-amber-900">
            {connected ? 'Local QA · simulated' : 'Local preview'}
          </span>
        </header>
        <section className="space-y-5 rounded-2xl border bg-white p-5 shadow-sm sm:p-7">
          <div>
            <h1 className="text-2xl font-bold tracking-tight">
              {selecting
                ? 'Choose your Pro pass'
                : step === 'review'
                  ? 'Review payment'
                  : 'Payment simulation'}
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              {connected
                ? 'Test account only. No real wallet prompt or charge.'
                : 'Test only. No phone prompt, charge or account change.'}
            </p>
            {connected && !unavailable && (
              <p
                className="mt-3 rounded-xl bg-indigo-50 p-3 font-semibold text-indigo-800"
                role="status"
              >
                {busy
                  ? 'Checking test account…'
                  : account.plan === 'pro' && account.end
                    ? 'Pro · Access until ' +
                      new Intl.DateTimeFormat('en-GB', {
                        dateStyle: 'medium',
                        timeStyle: 'short',
                        timeZone: 'Africa/Dar_es_Salaam',
                      }).format(new Date(account.end)) +
                      ' EAT'
                    : 'Current plan: Free'}
              </p>
            )}
          </div>
          {unavailable ? (
            <div role="alert">
              Could not confirm the payment status. Check again before retrying.
              <button className={action} disabled={busy} onClick={() => request('status')}>
                Reload status
              </button>
            </div>
          ) : busy ? null : selecting ? (
            <form
              className="space-y-5"
              onSubmit={(event) => {
                event.preventDefault();
                if (!/^(?:0|\+?255)[67]\d{8}$/.test(digits)) return setError(true);
                setStep('review');
              }}
            >
              <fieldset>
                <legend className="mb-2 font-semibold">1. Access duration</legend>
                <div className="grid grid-cols-2 gap-2">
                  {passes.map((item) => (
                    <label key={item.days} className={option}>
                      <input
                        type="radio"
                        name="duration"
                        checked={pass === item}
                        onChange={() => setPass(item)}
                      />
                      <span className="text-sm">
                        {item.days} days
                        <strong className="block text-indigo-700">
                          TZS {item.amount.toLocaleString('en-US')}
                        </strong>
                      </span>
                    </label>
                  ))}
                </div>
                <p className="mt-2 text-sm text-slate-600">
                  Tailor CVs, analyse applications and write cover letters. No automatic renewal.
                </p>
              </fieldset>
              <fieldset>
                <legend className="mb-2 font-semibold">2. Mobile wallet</legend>
                <div className="grid gap-2 text-sm sm:grid-cols-2">
                  {(Object.keys(wallets) as Wallet[]).map((key) => (
                    <label key={key} className={option}>
                      <input
                        type="radio"
                        name="wallet"
                        checked={wallet === key}
                        onChange={() => setWallet(key)}
                      />
                      {wallets[key]}
                    </label>
                  ))}
                </div>
              </fieldset>
              <div>
                <label htmlFor="phone" className="font-semibold">
                  3. Test mobile number
                </label>
                <input
                  id="phone"
                  readOnly={connected}
                  type="tel"
                  autoComplete="off"
                  maxLength={22}
                  value={phone}
                  aria-invalid={error}
                  aria-describedby="hint"
                  className="mt-2 w-full rounded-xl border p-3"
                  onChange={(e) => {
                    setPhone(e.target.value);
                    setError(false);
                  }}
                />
                <p id="hint" className="mt-1 text-sm text-slate-600">
                  Keep the example number. Never enter a wallet PIN here.
                </p>
                {error && (
                  <p role="alert" className="text-sm text-red-700">
                    Use a Tanzanian mobile number like 0700 000 000 or +255 700 000 000.
                  </p>
                )}
              </div>
              <button className={action}>Review · {total}</button>
            </form>
          ) : (
            <div className="space-y-4" aria-live="polite">
              <div className="rounded-xl bg-indigo-50 p-4">
                <strong className="block text-xl">
                  {total} · {pass.days} days
                </strong>
                <p>
                  {wallets[wallet]} · +255 ••• •• {digits.slice(-4)}
                </p>
                <p className="mt-2 text-sm">
                  One payment. Access starts after confirmation and ends after {pass.days} days. No
                  automatic renewal.
                </p>
              </div>
              {step === 'review' ? (
                <>
                  <button className={action} onClick={() => advance('pending')}>
                    Simulate wallet request
                  </button>
                  <button className="w-full p-3 text-indigo-700" onClick={() => setStep('choose')}>
                    Edit details
                  </button>
                </>
              ) : step === 'pending' || step === 'timeout' ? (
                <>
                  <p role="status">
                    {step === 'pending'
                      ? 'Waiting for simulated wallet confirmation.'
                      : outcomes.timeout}
                  </p>
                  {connected && step === 'timeout' ? (
                    <button className={action} onClick={() => request('check', { id: account.id })}>
                      Check payment status
                    </button>
                  ) : (
                    <>
                      <p className="text-sm font-semibold">Choose a test outcome</p>
                      <div className="flex flex-wrap gap-2">
                        <button className={option} onClick={() => advance('approved')}>
                          Approve
                        </button>
                        <button className={option} onClick={() => advance('declined')}>
                          Decline
                        </button>
                        {step === 'pending' && (
                          <button className={option} onClick={() => advance('timeout')}>
                            Timeout
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </>
              ) : (
                <>
                  {connected && step === 'approved' ? (
                    <>
                      <p role="status">
                        Simulated payment confirmed. Pro is active on this test account.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button className={option} onClick={() => advance('refunded')}>
                          Simulate refund
                        </button>
                        <button className={option} onClick={() => advance('reversed')}>
                          Simulate reversal
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <p role="status">{outcomes[step]}</p>
                      <button className={action} onClick={() => setStep('choose')}>
                        Return to passes
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
