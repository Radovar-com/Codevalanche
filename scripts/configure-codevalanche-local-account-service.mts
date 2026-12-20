import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import {Pool} from 'pg'
import {loadCodevalancheAccountsMigrationsFromDir} from '../lib/codevalanche/accounts/migrationRunner.ts'
import {CODEVALANCHE_INSIGHTS_MIGRATIONS_RELATIVE_DIR,runCodevalancheInsightsMigrations} from '../lib/codevalanche/accounts/insightsMigrationRunner.ts'
if(!process.env.LOCALAPPDATA)throw new Error('This local setup requires Windows LOCALAPPDATA')
const root=path.join(process.env.LOCALAPPDATA,'Codevalanche','AccountsInfra')
const config=JSON.parse(fs.readFileSync(path.join(root,'local-infra.json'),'utf8'))
const original=JSON.parse(fs.readFileSync(config.secretsPath,'utf8'))
const destination=path.join(root,'secrets','account-service-local.json')
if(fs.existsSync(destination))throw new Error('Local account service already configured; inspect before changing it')
const secret=()=>crypto.randomBytes(40).toString('base64url')
const generated={insightsPassword:secret(),insightsMaintenancePassword:secret(),serviceSecret:secret(),adminToken:secret(),sessionSecret:secret(),launchToken:secret(),admissionSecret:secret()}
function scram(password:string){const salt=crypto.randomBytes(16);const salted=crypto.pbkdf2Sync(password,salt,4096,32,'sha256');const clientKey=crypto.createHmac('sha256',salted).update('Client Key').digest();const storedKey=crypto.createHash('sha256').update(clientKey).digest('base64');const serverKey=crypto.createHmac('sha256',salted).update('Server Key').digest('base64');return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${storedKey}:${serverKey}`}
const admin=new Pool({host:'127.0.0.1',port:5433,user:'postgres',password:original.keycloakPostgresPassword,database:'postgres',max:1})
try{
 const exists=await admin.query("SELECT 1 FROM pg_database WHERE datname='codevalanche_insights'")
 if(exists.rows.length)throw new Error('Refusing to replace existing insights database')
 await admin.query('CREATE ROLE codevalanche_insights_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS')
 await admin.query(`CREATE ROLE codevalanche_insights_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${scram(generated.insightsPassword)}'`)
 await admin.query(`CREATE ROLE codevalanche_insights_maintenance LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS PASSWORD '${scram(generated.insightsMaintenancePassword)}'`)
 await admin.query('CREATE DATABASE codevalanche_insights OWNER codevalanche_insights_owner')
 await admin.query('REVOKE ALL ON DATABASE codevalanche_insights FROM PUBLIC')
 await admin.query('GRANT CONNECT ON DATABASE codevalanche_insights TO codevalanche_insights_app,codevalanche_insights_maintenance')
}finally{await admin.end()}
const db=new Pool({host:'127.0.0.1',port:5433,user:'postgres',password:original.keycloakPostgresPassword,database:'codevalanche_insights',max:1})
try{
 await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC')
 await db.query('SET ROLE codevalanche_insights_owner')
 await db.query(fs.readFileSync('db/insights.sql','utf8'))
 await db.query(`GRANT USAGE ON SCHEMA insights TO codevalanche_insights_app,codevalanche_insights_maintenance;
 GRANT SELECT,INSERT ON insights.event,insights.audit,insights.account_reference TO codevalanche_insights_app;
 GRANT SELECT,INSERT,UPDATE ON insights.feedback,insights.rate_limit,insights.deletion_job TO codevalanche_insights_app;
 GRANT SELECT,UPDATE ON insights.deletion_job TO codevalanche_insights_maintenance;
 GRANT SELECT,INSERT ON insights.erasure_receipt TO codevalanche_insights_maintenance;
 GRANT DELETE ON insights.event,insights.feedback,insights.account_reference TO codevalanche_insights_maintenance;
 GRANT SELECT(user_id) ON insights.event,insights.feedback TO codevalanche_insights_maintenance;
 GRANT SELECT(subject,app_user_id) ON insights.account_reference TO codevalanche_insights_maintenance;`)
 // A fresh database gets the same forward-only chain a deployed one receives (still as the schema owner).
 await runCodevalancheInsightsMigrations({client:db,migrations:loadCodevalancheAccountsMigrationsFromDir(CODEVALANCHE_INSIGHTS_MIGRATIONS_RELATIVE_DIR)})
}finally{await db.end()}
const issuer='https://localhost:8443/realms/creator'
const tokenResponse=await fetch('https://localhost:8443/realms/master/protocol/openid-connect/token',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({grant_type:'password',client_id:'admin-cli',username:original.keycloakBootstrapAdminUsername,password:original.keycloakBootstrapAdminPassword})})
if(!tokenResponse.ok)throw new Error('Keycloak local bootstrap authentication failed')
const token=await tokenResponse.json() as {access_token:string}
async function kc(route:string,method='GET',body?:unknown):Promise<any>{const r=await fetch('https://localhost:8443/admin/realms/creator'+route,{method,headers:{authorization:`Bearer ${token.access_token}`,'content-type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok)throw new Error(`Local Keycloak configuration failed: ${r.status}`);return r.status===204||r.status===201?null:r.json()}
await kc('/clients','POST',{clientId:'codevalanche-local-account-service',name:'Local account service',protocol:'openid-connect',enabled:true,publicClient:false,secret:generated.serviceSecret,standardFlowEnabled:false,directAccessGrantsEnabled:false,serviceAccountsEnabled:true,fullScopeAllowed:false})
const [service]=await kc('/clients?clientId=codevalanche-local-account-service')
const serviceUser=await kc(`/clients/${service.id}/service-account-user`)
const [realmManagement]=await kc('/clients?clientId=realm-management')
const roles=await kc(`/clients/${realmManagement.id}/roles`)
await kc(`/users/${serviceUser.id}/role-mappings/clients/${realmManagement.id}`,'POST',roles.filter((r:any)=>['manage-users','view-users','query-users'].includes(r.name)))
await kc(`/clients/${service.id}/scope-mappings/clients/${realmManagement.id}`,'POST',roles.filter((r:any)=>['manage-users','view-users','query-users'].includes(r.name)))
await kc('/clients','POST',{clientId:'creator-web-test',name:'Codevalanche local website',protocol:'openid-connect',enabled:true,publicClient:true,standardFlowEnabled:true,directAccessGrantsEnabled:false,implicitFlowEnabled:false,fullScopeAllowed:false,redirectUris:['https://localhost:9443/codevalanche/oidc/callback'],webOrigins:[],attributes:{'pkce.code.challenge.method':'S256'},defaultClientScopes:['profile','email'],optionalClientScopes:['offline_access']})
for(const clientId of ['creator-ios','creator-desktop']){
 const [client]=await kc(`/clients?clientId=${clientId}`)
 if(client)await kc(`/clients/${client.id}/protocol-mappers/models`,'POST',{name:'Codevalanche account API audience',protocol:'openid-connect',protocolMapper:'oidc-audience-mapper',config:{'included.custom.audience':'codevalanche-accounts','id.token.claim':'false','access.token.claim':'true'}})
}
// ClientRepresentation updates do not reliably modify scope associations.
// Use the dedicated endpoints and include Keycloak's basic subject/session claims.
const realmScopes=await kc('/client-scopes')
for(const clientId of ['creator-web-test','creator-ios','creator-desktop']){
 const [client]=await kc(`/clients?clientId=${clientId}`)
 for(const [name,type] of [['basic','default'],['profile','default'],['email','default'],['offline_access','optional']]){
  const scope=realmScopes.find((s:any)=>s.name===name)
  if(!scope)throw new Error('Required identity scope missing')
  await kc(`/clients/${client.id}/${type}-client-scopes/${scope.id}`,'PUT')
 }
}
const url=(port:number,user:string,password:string,database:string)=>`postgresql://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`
const env={NODE_ENV:'development',NODE_USE_SYSTEM_CA:'1',CODEVALANCHE_NEXT_DIST_DIR:'scratchpad/real-account-next',CODEVALANCHE_SERVICE_MODE:'accounts',CODEVALANCHE_IDENTITY_ADAPTER:'desktop-cookie',CODEVALANCHE_ACCOUNTS_MODE:'oidc',CODEVALANCHE_ACCOUNTS_ENABLED:'1',CODEVALANCHE_WEB_AUTH_ORIGIN:'https://localhost:9443',CODEVALANCHE_OIDC_ISSUER_URL:issuer,CODEVALANCHE_OIDC_CLIENT_ID:'creator-web-test',CODEVALANCHE_OIDC_SCOPES:'openid profile email offline_access',CODEVALANCHE_SESSION_SECRET:generated.sessionSecret,CODEVALANCHE_DESKTOP_LAUNCH_TOKEN:generated.launchToken,CODEVALANCHE_DESKTOP_ADMISSION_SECRET:generated.admissionSecret,CODEVALANCHE_DATABASE_URL:url(5432,'creator_app',original.codevalancheAppPassword,'creator_accounts'),CODEVALANCHE_INSIGHTS_DATABASE_URL:url(5433,'codevalanche_insights_app',generated.insightsPassword,'codevalanche_insights'),CODEVALANCHE_ACCOUNTS_SERVICE_CLIENT_ID:'codevalanche-local-account-service',CODEVALANCHE_ACCOUNTS_SERVICE_CLIENT_SECRET:generated.serviceSecret,CODEVALANCHE_ACCOUNTS_API_AUDIENCE:'codevalanche-accounts',CODEVALANCHE_ACCOUNTS_ADMIN_TOKEN:generated.adminToken,CODEVALANCHE_ACCOUNTS_PROTECTED_USER_IDS:serviceUser.id,CODEVALANCHE_ACCOUNTS_ALLOWED_ORIGINS:'http://127.0.0.1:4184,https://localhost:9443'}
fs.writeFileSync(destination,JSON.stringify({env,serviceUserId:serviceUser.id,insightsMaintenanceUrl:url(5433,'codevalanche_insights_maintenance',generated.insightsMaintenancePassword,'codevalanche_insights')},null,2))
console.log('Real local account service configured. Secrets remain in the protected infrastructure directory.')
