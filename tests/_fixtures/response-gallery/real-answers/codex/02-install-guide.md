1. **Install Node.js LTS.**
   - Open PowerShell and install Node.js:
     ```powershell
     winget install --id OpenJS.NodeJS.LTS --exact
     ```
   - Restart PowerShell, then verify Node.js and npm:
     ```powershell
     node --version
     npm.cmd --version
     ```
   - These instructions use `npm.cmd` to avoid PowerShell script execution policy issues.

2. **Create the project and install development dependencies.**
   - Create a directory, initialize npm, and install TypeScript, Node.js types, and `tsx`:
     ```powershell
     mkdir my-node-app
     cd my-node-app
     npm.cmd init -y
     npm.cmd install --save-dev typescript @types/node tsx
     ```

3. **Configure TypeScript.**
   - Create `tsconfig.json` in the project root with this content:
     ```json
     {
       "compilerOptions": {
         "target": "ES2022",
         "module": "NodeNext",
         "moduleResolution": "NodeNext",
         "rootDir": "src",
         "outDir": "dist",
         "strict": true,
         "types": ["node"],
         "sourceMap": true,
         "noEmitOnError": true,
         "skipLibCheck": true
       },
       "include": ["src/**/*.ts"],
       "exclude": ["node_modules", "dist"]
     }
     ```

4. **Configure ES modules and npm scripts.**
   - Run these commands to update `package.json` while preserving the installed dependencies:
     ```powershell
     npm.cmd pkg set type=module
     npm.cmd pkg set 'scripts.dev=tsx watch src/index.ts'
     npm.cmd pkg set 'scripts.check=tsc --noEmit'
     npm.cmd pkg set 'scripts.build=tsc'
     npm.cmd pkg set 'scripts.start=node dist/index.js'
     ```
   - The relevant fields in `package.json` should now look like this:
     ```json
     {
       "type": "module",
       "scripts": {
         "dev": "tsx watch src/index.ts",
         "check": "tsc --noEmit",
         "build": "tsc",
         "start": "node dist/index.js"
       }
     }
     ```

5. **Create the entry point.**
   - Create `src/index.ts` using PowerShell:
     ```powershell
     New-Item -ItemType Directory -Path src
     @'
     const message: string = "Hello from Node.js + TypeScript!";
     console.log(message);
     '@ | Set-Content -Path src/index.ts -Encoding utf8
     ```
   - With this ES module configuration, use `.js` extensions for relative imports in TypeScript—for example, `import { greet } from "./greet.js"`.

6. **Run and verify the project.**
   - Follow this sequence:
     1. Start development mode; saving source files restarts the program:
        ```powershell
        npm.cmd run dev
        ```
     2. Press **Ctrl+C**, then check types and compile:
        ```powershell
        npm.cmd run check
        npm.cmd run build
        ```
     3. Run the compiled JavaScript:
        ```powershell
        npm.cmd start
        ```
   - You should see `Hello from Node.js + TypeScript!`. Development mode runs TypeScript directly; the build writes JavaScript into `dist`.