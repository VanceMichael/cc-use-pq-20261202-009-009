import type { Actor, Policy } from './model.js';

const people: [string, Actor['role'], string][] = [
  ['Lark','author','Hill'], ['Jun','author','Valley'], ['Moss','author','Grove'],
  ['Rook','reviewer','Hill'], ['Oak','reviewer','Pages'], ['Pine','reviewer','Desk'],
  ['Reed','reviewer','Study'], ['Elm','reviewer','Grove'],
  ['Editor','editor','Festival'], ['EditorTwo','editor','Press'], ['Library','library','Stacks'], ['Branch','library','Archive'],
];
export const samplePolicy: Policy = {
  id:'SpringInk',intakeUntil:20,reviewUntil:90,decisionUntil:110,
  panelSize:3,minimumScores:2,qualifyingScore:72,
  criteria:[{id:'voice',weight:60},{id:'structure',weight:40}],
  slots:{novel:1,short:1},
  demand:[
    {language:'zh',use:'reading-room',region:'Local',starts:140,ends:300},
    {language:'en',use:'public-catalog',region:'Local',starts:160,ends:250},
  ],
  actors:people.map(([id,role,affiliation])=>({
    id,role,affiliation,languages:role==='reviewer'?['zh','en']:[],
    categories:role==='reviewer'?['novel','short']:[],load:role==='reviewer'?2:0,
  })),
};
