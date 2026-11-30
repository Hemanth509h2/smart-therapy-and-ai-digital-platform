'use client';

import React, { useState, useEffect } from 'react';
import { useAuthStore } from '@/store/useAuthStore';
import { updateModuleState, subscribeToModuleState } from '@/services/sessionSync';
import { logModuleEvent } from '@/lib/sessionEvents';
import { staadSpeak, staadCancel } from '@/lib/voice/staadVoice';
import { evaluateArithmetic } from '@/lib/safeArithmetic';

interface CalcState {
  display: string;
  speech: string;
}

interface TalkingCalculatorModuleProps {
  sessionId: string;
  role: 'therapist' | 'client';
  isLocked: boolean;
}

export default function TalkingCalculatorModule({ sessionId, isLocked }: TalkingCalculatorModuleProps) {
  const { uid } = useAuthStore();
  const [state, setState] = useState<CalcState>({ display: '', speech: 'Hello' });
  const isInteractive = !isLocked;

  useEffect(() => {
    const unsubscribe = subscribeToModuleState(sessionId, 'talking_calculator', (syncedState) => {
      // Shared state is written by the other participant: accept plain strings only.
      if (syncedState && typeof syncedState.display === 'string' && typeof syncedState.speech === 'string') {
        setState({ display: syncedState.display.slice(0, 200), speech: syncedState.speech.slice(0, 200) });
      }
    });
    return () => unsubscribe();
  }, [sessionId]);

  const handlePress = (val: string) => {
    if (!isInteractive) return;

    let nextDisplay = state.display;
    let nextSpeech = '';

    if (val === 'C') {
      nextDisplay = '';
      nextSpeech = 'Cleared';
    } else if (val === '=') {
      // Never eval(): the display comes from shared session state, which the
      // other participant can write.
      const result = evaluateArithmetic(state.display);
      if (result === null) {
        nextDisplay = 'Error';
        nextSpeech = 'Try again';
      } else {
        nextDisplay = String(result);
        nextSpeech = `Equals ${result}`;
        logModuleEvent(sessionId, {
          module: 'talking_calculator',
          type: 'calculation',
          detail: `Worked out ${state.display} = ${result}`,
        });
      }
    } else {
      nextDisplay += val;
      nextSpeech = val;
    }

    const nextState = { display: nextDisplay, speech: nextSpeech };
    setState(nextState);
    updateModuleState(sessionId, 'talking_calculator', nextState, uid || 'anonymous');

    // Numbers and operators are read out in English. staadVoice turns the
    // operator keys into words ("*" → "times", "/" → "divided by", "-3" →
    // "minus 3"); the display keeps the symbols. A floating-point result such as
    // 0.30000000000000004 is rounded for speech only, so it is not read out as a
    // string of seventeen digits.
    const spokenText = nextSpeech.replace(/\d+\.\d{5,}/g, (num) => String(Number(Number(num).toFixed(4))));
    staadCancel();
    staadSpeak({ text: spokenText, language: 'en-IN', type: 'feedback' });
  };

  return (
    <div className="flex flex-col items-center justify-center p-6 bg-white rounded-2xl border border-border/60 shadow-sm max-w-sm mx-auto">
      <div className="text-center mb-6">
        <h3 className="text-2xl font-heading text-primary">Talking Calculator</h3>
        <p className="text-xs text-muted-foreground mt-1 font-medium">Hear the numbers and calculations spoken aloud</p>
      </div>

      <div className="w-full bg-secondary/30 border border-border/40 rounded-2xl p-4 mb-4 text-right">
        <div className="text-sm text-[#4e684e] font-semibold min-h-[20px]">{state.speech}</div>
        <div className="text-3xl font-bold text-primary tracking-tight mt-1 overflow-x-auto min-h-[40px]">
          {state.display || '0'}
        </div>
      </div>

      <div className="grid grid-cols-4 gap-3 w-full">
        {['7', '8', '9', '/', '4', '5', '6', '*', '1', '2', '3', '-', 'C', '0', '=', '+'].map((btn) => (
          <button
            key={btn}
            onClick={() => handlePress(btn)}
            disabled={!isInteractive}
            className={`h-14 rounded-xl font-bold text-lg flex items-center justify-center transition-all ${
              btn === 'C' 
                ? 'bg-red-100 text-red-700 hover:bg-red-200' 
                : btn === '=' 
                ? 'bg-primary text-white hover:bg-primary/90 shadow-md'
                : ['/', '*', '-', '+'].includes(btn)
                ? 'bg-[#eaeaea] text-primary hover:bg-slate-200'
                : 'bg-[#f8fcf8] text-primary border border-border/60 hover:bg-muted/30'
            }`}
          >
            {btn}
          </button>
        ))}
      </div>
    </div>
  );
}
