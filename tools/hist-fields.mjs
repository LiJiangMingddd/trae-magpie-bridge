import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
const base = fileURLToPath(new URL('../logs/exchanges/', import.meta.url));
function events(id){const raw=fs.readFileSync(base+id+'.res','utf8');return raw.split(/\n\n+/).filter(Boolean).map(b=>{let eid='',ev='',data='';for(const l of b.split(/\n/)){if(l.startsWith('id:'))eid=l.slice(3).trim();else if(l.startsWith('event:'))ev=l.slice(6).trim();else if(l.startsWith('data:'))data+=l.slice(5).trim();}return{eid,ev,data};});}
for (const [id,eid] of [['00007','5'],['00007','14'],['00009','1'],['00009','30']]) {
  const e=events(id).find(x=>x.eid===eid);
  const d=JSON.parse(e.data).history_data;
  console.log(id,eid,'source=',d.source,'token_usage=',d.token_usage,'item_token_usage=',d.item_token_usage,'update_history_id=',d.update_history_id,'extra_info=',d.extra_info.slice(0,200));
}
fs.writeFileSync(fileURLToPath(new URL('../templates/model_config.json', import.meta.url)), JSON.stringify(JSON.parse(events('00005').find(x=>x.ev==='model_config').data), null, 1));
console.log('template saved');
