import test from 'node:test';
import assert from 'node:assert/strict';
import {currentMessageText, mailboxThreadRef, messageTimestamp, collectAttachments, extractDeterministicEvents} from '../supabase/functions/import-gmail-sync-worker/workerCore.ts';
import {isMailboxAuthorized, classifyAndExtractDocument} from '../supabase/functions/import-gmail-sync-worker/gapClosureCore.ts';
test('past quoted hold is not a new hold', () => {
  const message='Approved, please proceed.\nOn Tue, 8 Dec 2026, someone wrote:\n> hold shipment';
  assert.equal(currentMessageText(message),'Approved, please proceed.');
  assert.equal(extractDeterministicEvents(currentMessageText(message)).some(x=>x.event_type==='shipment_hold'),false);
});
test('Outlook-style quoted messages do not create fresh actions', () => {
  assert.equal(currentMessageText('Proceed with revised drafts.\nFrom: Sender <sender@example.com>\nPlease send the document'),'Proceed with revised drafts.');
});
test('thread identity scoped to mailbox, no arbitrary aliases',()=>{
  assert.notEqual(mailboxThreadRef('kunal@avira.co.id','123'),mailboxThreadRef('sales@avira.co.id','123'));
  const params={userRole:'admin',allowedRoles:['admin'],isConnected:true,syncEnabled:true};
  assert.equal(isMailboxAuthorized({...params,mailboxEmail:'sales@sapharmajaya.co.id'}).ok,false);
  assert.equal(isMailboxAuthorized({...params,mailboxEmail:'kunal@avira.co.id'}).ok,true);
});
test('message timestamps reflect Gmail rather than processing date',()=>{
  assert.equal(messageTimestamp('1798023600000'),new Date(1798023600000).toISOString());
  assert.equal(messageTimestamp('bad'),null);
});
test('signature inline images are excluded but an attached scan remains',()=>{
 const records=collectAttachments({parts:[{filename:'logo.png',headers:[{name:'Content-ID',value:'<logo>'}],body:{attachmentId:'a'}},{filename:'health.jpg',headers:[{name:'Content-Disposition',value:'attachment'},{name:'Content-ID',value:'<real-scan>'}],body:{attachmentId:'b'}}]});
 assert.deepEqual(records.map(x=>x.filename),['health.jpg']);
});
test('free sale and spaced Form AI use existing document type names',()=>{
 assert.equal(classifyAndExtractDocument('free sale certificate.pdf','Certificate of Free Sale').document_type,'FREE SALE CERTIFICATE');
 assert.equal(classifyAndExtractDocument('DRAFT FORM A-1.pdf','Form AI').document_type,'FORM A1');
});
