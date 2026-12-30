import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
const page=name=>readFileSync('src/components/finance/'+name+'.tsx','utf8');
const source=page('CAReports');
const code=stripTypeScriptTypes(source.slice(source.indexOf('async function readAllJournalLines'),source.indexOf('interface CAReportsProps')),{mode:'transform'});
function fetchPage(rows,fail=false){
 const supabase={rpc(){return {order(){return this},range(a,b){return a&&fail?{error:new Error('blocked')}:{data:rows.slice(a,b+1)}}}}}
 return Function('supabase',code+';return readAllJournalLines')(supabase)({})
}
const lines=Array.from({length:1106},(_,i)=>({journal_entry_id:'id'+i,line_number:1}))
for(const n of [0,499,500,1000,1106])test('CA pagination '+n,async()=>assert.deepEqual((await fetchPage(lines.slice(0,n))).data,lines.slice(0,n)))
test('CA duplicate rejected',()=>assert.rejects(fetchPage([...lines,lines[0]]),/Duplicate/))
test('CA partial load rejected',()=>assert.rejects(fetchPage(lines,true),/blocked/))
const ar=page('ReceivablesManager');
const fn=Function('dateRange','invoices','ageingRows','arFilter','view','loading','refreshing','loadError',ar.slice(ar.indexOf('  const reportCutoff ='),ar.indexOf('  const exportReceivables ='))+';return {exportRows,disableExport}')
const rows=[{id:1,due_date:'2026-11-01'},{id:2,due_date:'2027-01-01',payment_status:'partial'},{id:3,due_date:null}]
const calc=(filter,...rest)=>fn({endDate:'2026-12-30'},rows,[...rows].reverse(),filter,...rest)
for(const [key,ids] of [['overdue',[1]],['partial',[2]],['outstanding',[3,2,1]]])test('AR export '+key,()=>assert.deepEqual(calc(key,'invoices',false,false,null).exportRows.map(x=>x.id),ids))
test('reject stale exports',()=>{for(const args of [['payments',false,false,null],['invoices',true,false,null],['invoices',false,true,null],['invoices',false,false,'failure']])assert.ok(calc('overdue',...args).disableExport)})
test('integrity monitor hides placeholder checks',()=>assert.match(page('IntegrityMonitor'),/!loading && !error && lastRefreshed && <div/))
