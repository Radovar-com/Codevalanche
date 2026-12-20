/** Rebuild the pinned Lucide project-icon catalog from the installed package. */
import fs from 'node:fs';import path from 'node:path';import vm from 'node:vm';
const root='node_modules/lucide-react/dist/esm/icons', out='components/ui/icons', result={};
for(const file of fs.readdirSync(root).filter(x=>x.endsWith('.js')&&x!=='index.js').sort()){
 const name=file.slice(0,-3), source=fs.readFileSync(path.join(root,file),'utf8');
 const icon=source.match(/createLucideIcon\(([\s\S]*?)\);\s*\n\s*export/), alias=source.match(/export\s*\{\s*default\s*\}\s*from\s*['"]\.\/([^'"]+)\.js['"]/);
 if(icon){let nodes;vm.runInNewContext(`capture(${icon[1]})`,{capture:(_name,value)=>{nodes=value}},{timeout:1000});if(!Array.isArray(nodes))throw Error(`Invalid ${name}`);result[name]=nodes}
 else if(alias)result[name]=`@${alias[1]}`;else throw Error(`Unsupported ${name}`)
}
for(const [name,value] of Object.entries(result))if(typeof value==='string'&&!result[value.slice(1)])throw Error(`Missing alias ${name}`);
fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,'project-icon-data.ts'),`// Generated from the installed Lucide package; see scripts/generate-project-lucide-catalog.mjs.\nexport const PROJECT_ICON_NAMES = ${JSON.stringify(Object.keys(result))} as readonly string[]\n`);fs.writeFileSync(path.join(out,'project-icon-nodes.json'),JSON.stringify(result));console.log(`${Object.keys(result).length} Lucide icons and aliases`);
