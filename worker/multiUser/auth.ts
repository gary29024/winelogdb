import { createRemoteJWKSet,jwtVerify } from 'jose';
import { ApiError,appOrigin,body,cookie,hash,json,randomToken,seconds,setCookie,settings,type IdentityEnv,type Member } from './common';
import { signInAllowed,withinLimits,type RequestLimitEnv } from './requestLimits';
import { assignHandle,backfillHandles,handleProblem,handleTaken,normalizeHandle,validHandle } from './handles';

const keys=createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const SESSION='__Host-winelog';
const FLOW='__Host-winelog-flow';
const sessionAge=7*86400;
export async function authenticate(request:Request,env:IdentityEnv):Promise<Member>{
 const token=cookie(request,SESSION);if(!token)throw new ApiError(401,'Sign in required');
 const user=await env.DB.prepare("SELECT u.* FROM auth_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? AND u.status='active'").bind(await hash(token),seconds()).first<Member>();
 if(!user)throw new ApiError(401,'Session expired');
 // Accounts made before handles existed get one the first time they are seen,
 // and so does everyone else still without one, so friends lists fill in too.
 if(!user.handle){await backfillHandles(env.DB);user.handle=(await env.DB.prepare('SELECT handle FROM app_users WHERE id=?').bind(user.id).first<{handle:string|null}>())?.handle??null}
 return user;
}
export function verifyOrigin(request:Request,env:IdentityEnv){
 if(!['GET','HEAD','OPTIONS'].includes(request.method)&&request.headers.get('Origin')!==appOrigin(env))throw new ApiError(403,'Invalid request origin');
}
function profileName(value:unknown){
 if(typeof value!=='string')throw new ApiError(400,'Name is required');
 const name=value.trim().replace(/\s+/gu,' ');
 if(!name||[...name].length>60)throw new ApiError(400,'Name must be between 1 and 60 characters');
 return name;
}
/**
 * The stored onboarding state, rebuilt from the request rather than trusted.
 *
 * This column is read straight back out as part of /api/me, so an unbounded
 * body here would become part of every account payload for the life of the
 * account. Only step ids the app could have issued survive, and the cap is well
 * above the number of steps the tour defines.
 */
function tourState(data:Record<string,unknown>){
 const ids=Array.isArray(data.completed)?data.completed.filter((id):id is string=>typeof id==='string'&&/^[a-z][a-z0-9-]{0,39}$/.test(id)):[];
 return JSON.stringify({completed:[...new Set(ids)].slice(0,40),skipped:data.skipped===true});
}
/**
 * Whether this sign-in is the owner claiming their own account.
 *
 * OWNER_GOOGLE_SUB is exact and is honoured whenever it is set, but it asks the
 * operator to know their Google subject before they have ever signed in - which
 * they cannot read anywhere until they do. OWNER_EMAIL is the way out of that
 * circle: the address is checked against a Google-verified claim, and only while
 * no identity is bound to the owner account yet, so it is a one-time claim and
 * not a standing key.
 */
async function ownerClaim(env:IdentityEnv,claims:{sub:string;email:string}){
 if(env.OWNER_GOOGLE_SUB)return claims.sub===env.OWNER_GOOGLE_SUB;
 const expected=env.OWNER_EMAIL?.trim().toLowerCase();
 if(!expected||claims.email.trim().toLowerCase()!==expected)return false;
 const bound=await env.DB.prepare("SELECT 1 AS bound FROM auth_identities WHERE user_id='owner'").first<{bound:number}>();
 return !bound;
}

/** Thrown when sign-up is refused, with a short code the login page turns into a message. */
export class SignInRefused extends ApiError{constructor(status:number,message:string,public code:'full'|'suspended'){super(status,message)}}
/**
 * Signs a Google account in, creating it on first sign-in. Anyone with a
 * verified Google account can join as a member while the member limit has
 * room; invitations are no longer needed. The limit is checked inside the
 * INSERT itself, so two people signing up for the last place cannot both get it.
 * A suspended member does not take up a place.
 */
export async function bindGoogleAccount(env:IdentityEnv,claims:{sub:string;email:string;name:string}){
 const existing=await env.DB.prepare('SELECT u.* FROM auth_identities i JOIN app_users u ON u.id=i.user_id WHERE i.provider=? AND i.subject=?').bind('google',claims.sub).first<Member>();
 if(existing){if(existing.status!=='active')throw new SignInRefused(403,'Account suspended','suspended');return existing}
 const isOwner=await ownerClaim(env,claims);
 const id=isOwner?'owner':crypto.randomUUID();
 const full=()=>new SignInRefused(403,'WineLog is full right now. Please try again later.','full');
 if(!isOwner){
  const config=await settings(env.DB);
  const count=await env.DB.prepare("SELECT count(*) AS n FROM app_users WHERE role='member' AND status='active'").first<{n:number}>();
  if((count?.n??0)>=config.memberLimit)throw full();
 }
 try{
  await env.DB.batch([
   isOwner?env.DB.prepare("INSERT INTO app_users(id,email,display_name,role) VALUES(?,?,?,'owner') ON CONFLICT(id) DO UPDATE SET email=excluded.email,display_name=excluded.display_name,role='owner',status='active'").bind(id,claims.email,claims.name):
    env.DB.prepare("INSERT INTO app_users(id,email,display_name,role) SELECT ?,?,?,'member' WHERE (SELECT count(*) FROM app_users WHERE role='member' AND status='active')<json_extract((SELECT value_json FROM pilot_settings WHERE id=1),'$.memberLimit')").bind(id,claims.email,claims.name),
   // When the conditional INSERT above adds nothing, this foreign key fails and the whole batch rolls back.
   env.DB.prepare('INSERT INTO auth_identities(provider,subject,user_id) VALUES(?,?,?)').bind('google',claims.sub,id),
   env.DB.prepare('INSERT OR IGNORE INTO credit_wallets(user_id) VALUES(?)').bind(id)
  ]);
 }catch(error){
  if(!isOwner&&!await env.DB.prepare('SELECT 1 FROM app_users WHERE id=?').bind(id).first())throw full();
  throw error;
 }
 const handle=await assignHandle(env.DB,id,claims.name);
 return {id,email:claims.email,display_name:claims.name,handle,role:isOwner?'owner':'member',status:'active'} as Member;
}
export async function authRoute(request:Request,env:IdentityEnv&RequestLimitEnv):Promise<Response|null>{
 const url=new URL(request.url);
 // Signing out, here or everywhere, always goes through.
 const signedIn=async()=>{const member=await authenticate(request,env);await withinLimits(request,env,member);return member};
 if(url.pathname==='/api/public/config'&&request.method==='GET')return json({supportEmail:env.SUPPORT_EMAIL?.trim()||null});
 if(url.pathname==='/api/auth/login')return json({error:'Password login has been retired. Use Google.'},410);
 if(url.pathname==='/api/auth/google/start'&&request.method==='GET'){
  if(!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET||!(env.OWNER_GOOGLE_SUB||env.OWNER_EMAIL))throw new ApiError(503,'Google sign-in has not been configured');
  if(!env.AUTH_SECRET||env.AUTH_SECRET.length<32)throw new ApiError(503,'AUTH_SECRET must be at least 32 characters');
  const origin=appOrigin(env),state=randomToken(),nonce=randomToken(),verifier=randomToken();
  if(!await signInAllowed(request,env))return new Response(null,{status:302,headers:{Location:`${origin}/login?error=busy`,'Cache-Control':'no-store'}});
  await env.DB.prepare('INSERT INTO auth_flows(state_hash,nonce,verifier,invitation_hash,expires_at) VALUES(?,?,?,?,?)').bind(await hash(state),nonce,verifier,null,seconds()+600).run();
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(verifier)));
  const challenge=btoa(String.fromCharCode(...digest)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  const target=new URL('https://accounts.google.com/o/oauth2/v2/auth');target.search=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:`${origin}/api/auth/google/callback`,response_type:'code',scope:'openid email profile',state,nonce,code_challenge:challenge,code_challenge_method:'S256'}).toString();
  return new Response(null,{status:302,headers:{Location:target.toString(),'Set-Cookie':setCookie(FLOW,state,600),'Cache-Control':'no-store'}});
 }
 if(url.pathname==='/api/auth/google/callback'&&request.method==='GET'){
  const origin=appOrigin(env),state=url.searchParams.get('state')||'';if(!state||state!==cookie(request,FLOW))throw new ApiError(400,'Invalid sign-in state');
  const flow=await env.DB.prepare('DELETE FROM auth_flows WHERE state_hash=? AND expires_at>? RETURNING nonce,verifier,invitation_hash').bind(await hash(state),seconds()).first<{nonce:string;verifier:string;invitation_hash:string|null}>();
  if(!flow||!url.searchParams.get('code'))throw new ApiError(400,'Sign-in expired or cancelled');
  const reply=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams({code:url.searchParams.get('code')!,client_id:env.GOOGLE_CLIENT_ID!,client_secret:env.GOOGLE_CLIENT_SECRET!,redirect_uri:`${origin}/api/auth/google/callback`,grant_type:'authorization_code',code_verifier:flow.verifier}),signal:AbortSignal.timeout(15000)});
  const tokens=await reply.json() as {id_token?:string};if(!reply.ok||!tokens.id_token)throw new ApiError(401,'Google sign-in failed');
  const {payload}=await jwtVerify(tokens.id_token,keys,{issuer:['https://accounts.google.com','accounts.google.com'],audience:env.GOOGLE_CLIENT_ID,algorithms:['RS256'],requiredClaims:['sub','exp','iat','nonce','email']});
  if(payload.nonce!==flow.nonce||!payload.sub||payload.email_verified!==true||typeof payload.email!=='string')throw new ApiError(401,'Google identity could not be verified');
  let member:Member;
  try{member=await bindGoogleAccount(env,{sub:payload.sub,email:payload.email,name:typeof payload.name==='string'?payload.name:payload.email})}
  catch(error){
   // Send people back to the sign-in page with a reason instead of a bare JSON error.
   if(error instanceof SignInRefused){const headers=new Headers({Location:`${origin}/login?error=${error.code}`,'Cache-Control':'no-store'});headers.append('Set-Cookie',setCookie(FLOW,'',0));return new Response(null,{status:302,headers})}
   throw error;
  }
  const token=randomToken();await env.DB.prepare('INSERT INTO auth_sessions(token_hash,user_id,expires_at) VALUES(?,?,?)').bind(await hash(token),member.id,seconds()+sessionAge).run();
  const headers=new Headers({Location:`${origin}/`,'Cache-Control':'no-store'});headers.append('Set-Cookie',setCookie(SESSION,token,sessionAge));headers.append('Set-Cookie',setCookie(FLOW,'',0));return new Response(null,{status:302,headers});
 }
 if(url.pathname==='/api/auth/logout'&&request.method==='POST'){
  verifyOrigin(request,env);await env.DB.prepare('DELETE FROM auth_sessions WHERE token_hash=?').bind(await hash(cookie(request,SESSION))).run();return json({ok:true},200,{'Set-Cookie':setCookie(SESSION,'',0)});
 }
 if(url.pathname==='/api/me'&&request.method==='GET'){
  const member=await signedIn();
  // Waiting friend requests ride along so the top bar can show its dot without a request of its own.
  const waiting=await env.DB.prepare("SELECT count(*) AS n FROM friend_requests r JOIN app_users u ON u.id=r.sender_id AND u.status='active' WHERE r.recipient_id=? AND r.status='pending'").bind(member.id).first<{n:number}>();
  return json({user:member,friendRequests:Number(waiting?.n)||0});
 }
 if(url.pathname==='/api/me/handle-check'&&request.method==='GET'){
  const member=await signedIn(),handle=normalizeHandle(url.searchParams.get('handle')),problem=handleProblem(handle);
  if(problem)return json({handle,available:false,problem});
  const available=handle===member.handle||!await handleTaken(env.DB,handle,member.id);
  return json({handle,available,problem:available?null:'That user ID is taken'});
 }
 if(url.pathname==='/api/me'&&request.method==='PATCH'){
  verifyOrigin(request,env);const member=await signedIn(),data=await body(request);
  if(data.displayName===undefined&&data.handle===undefined)throw new ApiError(400,'Nothing to update');
  const display_name=data.displayName===undefined?member.display_name:profileName(data.displayName);
  const handle=data.handle===undefined?member.handle??null:validHandle(data.handle);
  if(handle&&handle!==member.handle&&await handleTaken(env.DB,handle,member.id))throw new ApiError(409,'That user ID is taken');
  // Shares, friendships and tastings point at the account id, so a new handle
  // or name changes only how the person is shown.
  try{await env.DB.prepare('UPDATE app_users SET display_name=?,handle=? WHERE id=?').bind(display_name,handle,member.id).run()}
  catch(error){if(/UNIQUE/i.test(String((error as Error).message)))throw new ApiError(409,'That user ID is taken');throw error}
  return json({user:{...member,display_name,handle}});
 }
 if(url.pathname==='/api/me/tour'&&request.method==='PATCH'){
  verifyOrigin(request,env);const member=await signedIn(),tour_state=tourState(await body(request));
  await env.DB.prepare('UPDATE app_users SET tour_state=? WHERE id=?').bind(tour_state,member.id).run();return json({user:{...member,tour_state}});
 }
 if(url.pathname==='/api/auth/logout-all'&&request.method==='POST'){verifyOrigin(request,env);const member=await authenticate(request,env);await body(request);await env.DB.prepare('DELETE FROM auth_sessions WHERE user_id=?').bind(member.id).run();return json({ok:true},200,{'Set-Cookie':setCookie(SESSION,'',0)})}
 if(url.pathname.startsWith('/api/auth/'))return json({error:'Unknown authentication endpoint'},404);
 return null;
}
