/** The optional document warmup never owns or publishes a session. */
export const staticStudioSessionWarmupScript = "if(location.pathname==='/studio')void fetch('/api/codevalanche/auth/session',{method:'GET',cache:'no-store',credentials:'same-origin'}).catch(()=>{});"
