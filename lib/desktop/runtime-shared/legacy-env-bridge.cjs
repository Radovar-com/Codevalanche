'use strict';

// Puntea de compatibilitate pentru variabilele de mediu, dupa redenumirea
// Creator -> Codevalanche.
//
// Codul citeste acum CODEVALANCHE_*, dar mediul de pe masina proprietarului -
// .env.local, configurarile de lansare, EXE-ul deja instalat si orice script
// pornit inainte de redenumire - inca livreaza CREATOR_*. In loc sa modificam
// 2014 puncte de citire, oglindim numele o singura data, la pornire.
//
// Oglindirea merge in ambele sensuri, ca sa functioneze si cazul invers: un
// mediu nou care seteaza doar CODEVALANCHE_*, alimentand cod vechi ramas
// (un sidecar dintr-o instalare anterioara) care inca cere CREATOR_*.
//
// Regula: o valoare deja prezenta nu se suprascrie niciodata. Daca cineva a
// setat explicit ambele nume, castiga ce a setat el.
//
// Nota Windows: se muteaza process.env in loc, care este case-insensitive pe
// Windows. O COPIE a lui process.env nu este, asa ca un apelant care trece un
// obiect propriu primeste semantica exacta a acelui obiect.

const LEGACY_PREFIX = 'CREATOR_';
const CURRENT_PREFIX = 'CODEVALANCHE_';

function applyLegacyEnvAliases(env) {
  const target = env || process.env;
  // Object.keys returneaza un instantaneu, deci adaugarea in bucla e sigura.
  const keys = Object.keys(target);
  const added = [];

  for (const key of keys) {
    let alias = null;
    if (key.startsWith(LEGACY_PREFIX)) {
      alias = CURRENT_PREFIX + key.slice(LEGACY_PREFIX.length);
    } else if (key.startsWith(CURRENT_PREFIX)) {
      alias = LEGACY_PREFIX + key.slice(CURRENT_PREFIX.length);
    }
    if (!alias) continue;
    if (target[alias] !== undefined) continue;
    const value = target[key];
    if (typeof value !== 'string') continue;
    target[alias] = value;
    added.push(alias);
  }

  return added;
}

module.exports = {
  LEGACY_PREFIX,
  CURRENT_PREFIX,
  applyLegacyEnvAliases,
};
