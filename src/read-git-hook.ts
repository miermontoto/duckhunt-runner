// la entrada del hook de ramas en lectura (t#738, read-git.ts): el cli del run la lanza antes de cada comando de su shell,
// así que no pasa por index.ts (cargaría el daemon entero): solo lo que el hook necesita.
import { readGitHookCommand } from './read-git.js';

readGitHookCommand(process.argv);
