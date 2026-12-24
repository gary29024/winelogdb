import { PageIntro } from '../../components/PageIntro';
import { JournalScopeRow } from '../wines/JournalScopeTabs';
import { CellarScope } from './CellarScope';
import './cellar.css';

export default function CellarPage(){
  return <section className="journal-page cellar-page">
    <PageIntro title="Cellar" description="Bottles you hold, waiting to be opened."/>
    <JournalScopeRow scope="cellar"/>
    <CellarScope/>
  </section>;
}
