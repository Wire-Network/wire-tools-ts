# Account-creation freeze

The flow proves the depot's account-creation Andon cord on a live cluster. Each
write is a Report Step; each assertion is a verify Step.

1. **Owners.** It creates `acfa` and `acfb` under the dev key and registers each as a
   tier-1 node owner with `sysio.roa::forcereg`.
2. **AccountRate.** It records the account-creation cord's starting clear count.
   Governance sets `sysio.roa::setacctrate` to 3 accounts per 7,200 s.
3. **AutomaticTrip.** The owners sponsor three `newuser` accounts. After two, the
   window counts 2 and the cord is clear. The third call pulls `sysio.andon::acctcord`
   inline, with the reason `account creation rate reached 3 newuser accounts in 7200 s
   (threshold 3)`. Every sponsorship records a `sponsors` row naming an existing
   `<creator>.<generated>` account. The clear count is unchanged. The custody cord
   (`sysio.andon::cord`) stays clear.
4. **Refusal.** A further `newuser` is refused with `the account-creation andon cord is
   pulled: account creation is frozen` and writes no sponsor row.
5. **ExemptPath.** Governance `newnameduser` creates `acfexempt` while the cord is
   pulled. The window count and the pulled cord are unchanged.
6. **PanicClear.** A delegate of `sysio.andon@clear` clears the cord through that permission.
   The clear count rises by one, and the cord's reason becomes the clear note.
7. **WindowRestart.** One `newuser` after the clear starts a new window. It counts 1
   account, and the cord stays clear.
8. **ManualPull.** A delegate of `sysio.andon@pull` pulls the cord with `sysio.andon::pullacct`.
   `newuser` is refused again, and the custody cord stays clear. A second clear
   raises the clear count by two in total.

Run it through `scripts/run-flow.mjs` with `scripts/flow-heartbeat-monitor.mjs`; it
needs no options beyond the standard cluster path.
