import './styles/remainingLayout.css';
import { PageSkeleton } from './components/PageSkeleton';
import { AccountPage } from './features/auth/AccountPage';
import { AdminPage } from './features/auth/AdminPage';
import { lazy,Suspense,useEffect,useState,type ReactNode } from 'react';
import { BrowserRouter,Navigate,Route,Routes,useParams,useSearchParams } from 'react-router-dom';
import { Layout } from './components/Layout';
import { LoadError } from './components/LoadError';
import { ErrorCatcher,NotFoundPage } from './components/PageProblem';
import { hasSession } from './lib/auth/client';
import type { WineDetail } from './features/wines/api';

const LwinReviewPage=lazy(()=>import('./features/wines/LwinReviewPage').then(module=>({default:module.LwinReviewPage})));
const SearchPage=lazy(()=>import('./features/search/SearchPage').then(module=>({default:module.SearchPage})));
const LibraryPage=lazy(()=>import('./features/wines/LibraryPage').then(module=>({default:module.LibraryPage})));
const CellarPage=lazy(()=>import('./features/cellar/CellarPage'));
const OpenBottlePage=lazy(()=>import('./features/cellar/OpenBottlePage').then(module=>({default:module.OpenBottlePage})));
const DetailPage=lazy(()=>import('./features/wines/DetailPage').then(module=>({default:module.DetailPage})));
const SharedWinesPage=lazy(()=>import('./features/wines/SharedWinesPage').then(module=>({default:module.SharedWinesPage})));
const UploadPage=lazy(()=>import('./features/uploads/UploadPage').then(module=>({default:module.UploadPage})));
const GroupScanPage=lazy(()=>import('./features/uploads/GroupScanPage').then(module=>({default:module.GroupScanPage})));
const BatchScanPage=lazy(()=>import('./features/uploads/BatchScanPage').then(module=>({default:module.BatchScanPage})));
const WineForm=lazy(()=>import('./features/wines/WineForm').then(module=>({default:module.WineForm})));
const LoginPage=lazy(()=>import('./features/auth/LoginPage').then(module=>({default:module.LoginPage})));
const AboutWineLogPage=lazy(()=>import('./features/legal/LegalPages').then(module=>({default:module.AboutWineLogPage})));
const PrivacyPolicyPage=lazy(()=>import('./features/legal/LegalPages').then(module=>({default:module.PrivacyPolicyPage})));
const TermsOfServicePage=lazy(()=>import('./features/legal/LegalPages').then(module=>({default:module.TermsOfServicePage})));
const ProducersPage=lazy(()=>import('./features/producers/ProducersPage').then(module=>({default:module.ProducersPage})));
const ProducerDetailPage=lazy(()=>import('./features/producers/ProducerDetailPage').then(module=>({default:module.ProducerDetailPage})));
const ResearchCampaignPage=lazy(()=>import('./features/producers/ResearchCampaignPage').then(module=>({default:module.ResearchCampaignPage})));
const PassportPage=lazy(()=>import('./features/journey/PassportPage').then(module=>({default:module.PassportPage})));
const VintagesPage=lazy(()=>import('./features/vintages/VintagesPage').then(module=>({default:module.VintagesPage})));
const VintageDetailPage=lazy(()=>import('./features/vintages/VintageDetailPage').then(module=>({default:module.VintageDetailPage})));
const AchievementsPage=lazy(()=>import('./features/achievements/AchievementsPage').then(module=>({default:module.AchievementsPage})));
const AchievementDetailPage=lazy(()=>import('./features/achievements/AchievementDetailPage').then(module=>({default:module.AchievementDetailPage})));
const CollectionEditorPage=lazy(()=>import('./features/achievements/CollectionEditorPage').then(module=>({default:module.CollectionEditorPage})));
const TastingsPage=lazy(()=>import('./features/tastings/TastingsPage').then(module=>({default:module.TastingsPage})));
const TastingDetailPage=lazy(()=>import('./features/tastings/TastingDetailPage').then(module=>({default:module.TastingDetailPage})));
const TastingSheetPage=lazy(()=>import('./features/tastings/TastingSheetPage').then(module=>({default:module.TastingSheetPage})));

function Edit(){
 const {id}=useParams(),[w,setW]=useState<WineDetail>(),[failed,setFailed]=useState<unknown>(null),[revision,setRevision]=useState(0),[attempt,setAttempt]=useState(0);
 useEffect(()=>{
  if(!id)return;
  let active=true;setFailed(null);
  import('./features/wines/api').then(({getWine})=>getWine(id)).then(wine=>{if(active)setW(wine)}).catch(error=>{if(active)setFailed(error??true)});
  return()=>{active=false};
 },[id,attempt]);
 if(failed)return <LoadError error={failed} fallback="This wine could not be loaded." onRetry={()=>setAttempt(value=>value+1)}/>;
 return w&&w.id===id?<section><h1>Edit {w.wineName}</h1><WineForm key={`${id}:${revision}`} id={id} initial={w} referenceWine={w} referenceInitiallyOpen={revision>0} onReferenceUpdated={wine=>{setW(wine);setRevision(value=>value+1)}} submitLabel="Save changes"/></section>:<PageSkeleton label="Loading wine…"/>;
}
function RequireSession({children}:{children:ReactNode}){return hasSession()?children:<Navigate to="/login" replace/>}
function RouteFallback(){return <PageSkeleton label="Loading…"/>}

/**
 * One address, two records. The cellar is a scope of the Journal rather than a
 * page of its own - the mobile nav is full at five tabs, and bottles you hold
 * are the same wines by the same producers - but they are separate queries over
 * separate tables, so the switch happens at the route rather than inside a page
 * that would then fetch both.
 */
// A bottle out of the cellar is still an ordinary new wine, so it is the same
// address with the holding named on it rather than a route of its own.
function NewWineRoute(){
  const [params]=useSearchParams();
  return params.get('holding')?<OpenBottlePage/>:<section><h1>Add wine</h1><WineForm/></section>;
}

function JournalRoute(){
  const [params]=useSearchParams();
  return params.get('scope')==='cellar'?<CellarPage/>:<LibraryPage/>;
}

export default function App(){return <BrowserRouter><ErrorCatcher><Suspense fallback={<RouteFallback/>}><Routes><Route path="/login" element={<LoginPage/>}/><Route path="/about" element={<AboutWineLogPage/>}/><Route path="/privacy" element={<PrivacyPolicyPage/>}/><Route path="/terms" element={<TermsOfServicePage/>}/><Route element={<RequireSession><Layout/></RequireSession>}><Route path="account" element={<AccountPage/>}/><Route path="admin" element={<AdminPage/>}/><Route path="admin/lwin-review" element={<LwinReviewPage/>}/><Route path="shared" element={<Navigate to="/journal" replace/>}/><Route path="shared/:id" element={<SharedWinesPage/>}/><Route index element={<PassportPage/>}/><Route path="passport" element={<Navigate to="/" replace/>}/><Route path="journal" element={<JournalRoute/>}/><Route path="search" element={<SearchPage/>}/><Route path="producers" element={<ProducersPage/>}/><Route path="producers/research-batch" element={<ResearchCampaignPage/>}/><Route path="producers/:id" element={<ProducerDetailPage/>}/><Route path="vintages" element={<VintagesPage/>}/><Route path="vintages/:village/:year" element={<VintageDetailPage/>}/><Route path="insights" element={<Navigate to="/vintages" replace/>}/><Route path="achievements" element={<AchievementsPage/>}/><Route path="achievements/new" element={<CollectionEditorPage/>}/><Route path="achievements/:id/edit" element={<CollectionEditorPage/>}/><Route path="achievements/:id" element={<AchievementDetailPage/>}/><Route path="tastings" element={<TastingsPage/>}/><Route path="tastings/:id" element={<TastingDetailPage/>}/><Route path="tastings/:id/sheet" element={<TastingSheetPage/>}/><Route path="upload" element={<UploadPage/>}/><Route path="group-scan" element={<GroupScanPage/>}/><Route path="batch-scan" element={<BatchScanPage/>}/><Route path="wines/new" element={<NewWineRoute/>}/><Route path="wines/:id" element={<DetailPage/>}/><Route path="wines/:id/edit" element={<Edit/>}/><Route path="*" element={<NotFoundPage/>}/></Route></Routes></Suspense></ErrorCatcher></BrowserRouter>}
