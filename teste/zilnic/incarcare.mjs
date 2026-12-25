// Cât de greu pornește calculatorul un program mărunt, măsurat în afara aplicației. Când `git --version`, care ține
// de obicei sub o secundă, stă peste cinci, un punct căzut nu spune nimic despre aplicație: proba trebuie reluată.
import { spawn } from 'node:child_process'

export const PREA_INCARCAT_MS = 5000

export class Incarcare {
  #oprita = false; #dinCand = null; #maxim = 0; #ceas = null

  porneste() { this.#masoara(); return this }

  #masoara() {
    if (this.#oprita) return
    this.#dinCand = Date.now()
    const gata = () => {
      if (this.#dinCand === null) return
      this.#maxim = Math.max(this.#maxim, Date.now() - this.#dinCand)
      this.#dinCand = null
      this.#ceas = setTimeout(() => this.#masoara(), 2000)
      this.#ceas.unref()
    }
    spawn('git', ['--version'], { stdio: 'ignore', windowsHide: true }).once('error', gata).once('close', gata).unref()
  }

  /** Cea mai lungă pornire de la ultima întrebare încoace; una încă neterminată se numără cât a stat până acum. */
  iaMaximul() {
    const maxim = Math.max(this.#maxim, this.#dinCand === null ? 0 : Date.now() - this.#dinCand)
    this.#maxim = 0
    return maxim
  }

  opreste() { this.#oprita = true; clearTimeout(this.#ceas) }
}
