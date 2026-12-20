import { randomUUID } from 'node:crypto';
import { validateReviewNoteContext } from './review-note-context.mjs';

export function reconcileReviewState(previous, candidateId) {
  return {candidateId, decision:previous?.candidateId === candidateId ? previous.decision : 'pending', notes:Array.isArray(previous?.notes) ? previous.notes : []};
}

export function applyReviewAction(state, action) {
  if (action.candidateId !== state.candidateId) throw new Error('Această versiune nu mai este varianta prezentată. Reîncarcă review-ul.');
  if (action.action === 'decision') {
    if (!['pending','changes_requested','approved'].includes(action.decision)) throw new Error('Decizie invalidă.');
    return {...state, decision:action.decision};
  }
  if (action.action === 'note') {
    const text = typeof action.text === 'string' ? action.text.trim() : '';
    if (!text || text.length > 4000) throw new Error('O notă trebuie să conțină între 1 și 4000 de caractere.');
    const element=action.element??{selector:'#root',label:'Observație generală'};
    if (typeof element.selector !== 'string' || typeof element.label !== 'string') throw new Error('Selectează elementul pentru notă.');
    const version = action.version === 'before' ? 'before':'after';
    // Conditions are the ones the frame rendered when the note was made
    // (M-FE W02). Absent stays absent (unknown); present but invalid is refused.
    const context = action.context === undefined || action.context === null ? undefined
      : validateReviewNoteContext(action.context, {noteCandidateId:state.candidateId, noteVersion:version});
    const note = {id:randomUUID(), candidateId:state.candidateId, text, element:{selector:element.selector.slice(0,500),label:element.label.slice(0,200)}, scenario:context?.scenario ?? String(action.scenario??'draft').slice(0,50), version, createdAt:new Date().toISOString(), ...(context ? {context} : {})};
    return {...state, notes:[...state.notes,note]};
  }
  if (action.action === 'delete_note') return {...state, notes:state.notes.filter(note => note.id !== action.id)};
  throw new Error('Acțiune necunoscută.');
}
