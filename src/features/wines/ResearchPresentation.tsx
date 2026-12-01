import { useMemo,type ReactNode } from 'react';
import type { DeepSearchResult } from '../../lib/db/schema';
import { sourceDisplayHost,sourceLinkLabel } from './researchSections';
import { RESEARCH_COPY } from './researchTranslation';

/**
 * How a Deep Search result reads, for anyone looking at it. Both wine detail
 * pages render research through these, so the shared copy matches the owner's.
 *
 * The owner-only diagnostics stay in DetailPage: claim evidence and quality
 * warnings answer "should I trust this run", which belongs to whoever paid for
 * it and can re-run it.
 */

const UNCITED_FIGURE_TITLE='Precise figure that could not be tied to a cited source';

/** The parts of a flagged sentence to look for in one line of text. Research
 * joins a very short sentence onto the one before it, even across bullets
 * ("Total acidity: 5.7 g/L. pH: 3.55." from two bullets), so a sentence that is
 * not in the line whole is looked for sentence by sentence. */
function uncitedParts(line:string,claim:string):string[]{
 if(!claim)return [];
 if(line.includes(claim))return [claim];
 return claim.split(/(?<=[.!?])\s+/).map(part=>part.trim()).filter(part=>part.length>=4&&line.includes(part));
}

/** Wrap each flagged sentence in a highlight. Sentences come from the same
 * text, so they match as substrings; one that does not is left unmarked. */
function highlightUncited(line:string,flagged:readonly string[]):ReactNode{
 const hits=flagged.flatMap(claim=>uncitedParts(line,claim)).map(claim=>({claim,at:line.indexOf(claim)})).sort((a,b)=>a.at-b.at||b.claim.length-a.claim.length);
 if(!hits.length)return line;
 const out:ReactNode[]=[];let cursor=0;
 for(const hit of hits){if(hit.at<cursor)continue;if(hit.at>cursor)out.push(line.slice(cursor,hit.at));out.push(<mark key={hit.at} className="uncited-figure" title={UNCITED_FIGURE_TITLE}>{hit.claim}<span className="uncited-figure-tag">unverified</span></mark>);cursor=hit.at+hit.claim.length}
 if(cursor<line.length)out.push(line.slice(cursor));
 return out;
}

/** `flagged` lists sentences carrying a precise figure (blend %, ageing time,
 * disgorgement date…) without a direct citation. They stay in the report,
 * highlighted so a reader does not take them as confirmed. */
export function ResearchText({text,flagged=[]}:{text:string;flagged?:readonly string[]}){
 const nodes:ReactNode[]=[],lines=text.trim().split(/\r?\n/);let paragraph:string[]=[],bullets:string[]=[];
 const flushParagraph=()=>{if(paragraph.length){nodes.push(<p key={`p-${nodes.length}`}>{highlightUncited(paragraph.join(' '),flagged)}</p>);paragraph=[]}},flushBullets=()=>{if(bullets.length){nodes.push(<ul key={`u-${nodes.length}`}>{bullets.map((item,index)=><li key={index}>{highlightUncited(item,flagged)}</li>)}</ul>);bullets=[]}};
 for(const raw of lines){const line=raw.trim();if(!line){flushParagraph();flushBullets();continue}const bullet=line.match(/^[-•]\s+(.*)$/);if(bullet){flushParagraph();bullets.push(bullet[1]);continue}flushBullets();paragraph.push(line)}flushParagraph();flushBullets();
 return <div className="research-text">{nodes}{flagged.length>0&&<small className="uncited-figure-note">Highlighted figures were found during research but could not be tied to a specific cited source. Treat them as unconfirmed.</small>}</div>;
}

export function DeepSources({sources,lang='en'}:{sources:DeepSearchResult['sources'];lang?:'en'|'zh'}){
 const groups=useMemo(()=>{
  const map=new Map<string,typeof sources>();
  for(const source of sources){const host=sourceDisplayHost(source)||'other sources',list=map.get(host)??[];list.push(source);map.set(host,list)}
  return [...map.entries()].sort(([,a],[,b])=>b.length-a.length);
 },[sources]);
 if(!sources.length)return null;
 // Unattributed redirects are not a website of their own, so they are not counted as one.
 const siteCount=groups.filter(([host])=>host!=='other sources').length;
 return <details className="deep-sources"><summary>{RESEARCH_COPY[lang].sources(sources.length,siteCount)}</summary>
  <div className="deep-sources-list">{groups.map(([host,items])=><div className="deep-source-group" key={host}><strong>{host}</strong>{items.map(item=><a key={item.url} href={item.url} target="_blank" rel="noreferrer">{sourceLinkLabel(item,host)}</a>)}</div>)}</div>
 </details>;
}
