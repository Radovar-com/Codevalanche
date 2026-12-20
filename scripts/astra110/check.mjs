try {
  const { runHygiene } = await import('./hygiene.mjs');
  runHygiene();
} catch {
  process.stdout.write('ASTRA-110 avertisment: scannerul nu poate fi încărcat, verifică instalarea dependențelor repository-ului și rulează din nou.\n');
}
