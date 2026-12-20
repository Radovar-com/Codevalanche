# Setting Up a Node.js + TypeScript Project on Windows

1. **Install Node.js**
   - Use the LTS release. `winget` is the simplest option on Windows 10/11.
   - Restart your terminal afterward so `PATH` updates take effect.

   ```powershell
   winget install OpenJS.NodeJS.LTS
   node --version
   npm --version
   ```

2. **Create the project folder and initialize npm**
   - Choose a path without spaces to avoid tooling issues.
   - The `-y` flag accepts all defaults for `package.json`.

   ```powershell
   mkdir C:\dev\my-ts-app
   Set-Location C:\dev\my-ts-app
   npm init -y
   ```

3. **Install TypeScript and development tooling**
   - Install these as dev dependencies so each project pins its own versions:
     - `typescript`: the compiler (`tsc`)
     - `tsx`: runs `.ts` files directly during development
     - `@types/node`: type definitions for Node's built-in modules

   ```powershell
   npm install --save-dev typescript tsx @types/node
   npx tsc --version
   ```

4. **Generate and configure `tsconfig.json`**
   - Generate a starter file, then replace its contents with the config below.
   - Key settings:
     - `rootDir` / `outDir` keep source and compiled output separate.
     - `strict` turns on all strict type-checking options.

   ```powershell
   npx tsc --init
   ```

   ```json
   {
     "compilerOptions": {
       "target": "ES2022",
       "module": "NodeNext",
       "moduleResolution": "NodeNext",
       "rootDir": "src",
       "outDir": "dist",
       "strict": true,
       "esModuleInterop": true,
       "skipLibCheck": true,
       "sourceMap": true
     },
     "include": ["src"]
   }
   ```

5. **Add npm scripts to `package.json`**
   - Set `"type": "module"` to use native ES modules.
   - Edit the `scripts` section so it looks like this:

   ```json
   {
     "name": "my-ts-app",
     "version": "1.0.0",
     "type": "module",
     "scripts": {
       "dev": "tsx watch src/index.ts",
       "build": "tsc",
       "start": "node dist/index.js"
     }
   }
   ```

6. **Write your first source file**
   - Create the `src` folder and an entry point.
   - `-Encoding utf8` prevents PowerShell from writing UTF-16, which can confuse some tools.

   ```powershell
   New-Item -ItemType Directory -Path src | Out-Null
   @'
   const greet = (name: string): string => `Hello, ${name}!`;
   console.log(greet("TypeScript"));
   '@ | Set-Content -Path src\index.ts -Encoding utf8
   ```

7. **Run, build, and verify**
   - Follow this sequence:
     1. Start dev mode. It reloads automatically when files change. Press `Ctrl+C` to stop.
     2. Compile to JavaScript in `dist\`.
     3. Run the compiled output with plain Node.

   ```powershell
   npm run dev
   npm run build
   npm start
   ```

8. **Add a `.gitignore` (optional but recommended)**
   - Exclude dependencies and build output from version control.

   ```powershell
   @'
   node_modules/
   dist/
   *.log
   '@ | Set-Content -Path .gitignore -Encoding utf8
   git init
   ```

**Result:** You now have a strict TypeScript project with hot-reload development (`npm run dev`), a production build (`npm run build`), and a runnable output (`npm start`).
