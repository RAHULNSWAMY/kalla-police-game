import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createClient } from '@supabase/supabase-js';
import { Copy, Play, Users, RefreshCw, LogOut } from 'lucide-react';

// Supabase client — must not throw: missing .env used to crash the whole app (blank screen)
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL?.trim();
const supabaseKey = import.meta.env.VITE_SUPABASE_ANON_KEY?.trim();
const supabase =
  supabaseUrl && supabaseKey ? createClient(supabaseUrl, supabaseKey) : null;

const TOTAL_ROUNDS = 3;

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function generateRoomCode() {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

function buildRoles(playerCount) {
  const roles = ['police', 'kalla', ...Array(Math.max(0, playerCount - 2)).fill('civilian')];
  return shuffle(roles);
}

export default function KallaPoliceGame() {
  // UI/game state
  const [screen, setScreen] = useState('welcome'); // welcome, create, join, lobby, playing, final
  const [roomCode, setRoomCode] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [hostId, setHostId] = useState('');
  const [currentPlayerId, setCurrentPlayerId] = useState(null);
  const [currentRoom, setCurrentRoom] = useState(null);
  const [players, setPlayers] = useState([]);
  const [currentRound, setCurrentRound] = useState(1);
  const [gamePhase, setGamePhase] = useState('picking'); // picking, revealing, guessing, scored
  const [pickedChits, setPickedChits] = useState({});
  const [revealedRoles, setRevealedRoles] = useState({});
  const [policeGuess, setPoliceGuess] = useState('');
  const [roundResult, setRoundResult] = useState(null);
  const [copied, setCopied] = useState(false);

  const playersChannelRef = useRef(null);
  const roomsChannelRef = useRef(null);

  const currentPlayer = useMemo(
    () => players.find((p) => p.id === currentPlayerId),
    [players, currentPlayerId]
  );
  const policePlayer = useMemo(
    () => players.find((p) => p.role === 'police'),
    [players]
  );
  const kallaPlayer = useMemo(
    () => players.find((p) => p.role === 'kalla'),
    [players]
  );
  const isHost = hostId && currentPlayerId && hostId === currentPlayerId;

  const cleanupSubscriptions = () => {
    if (!supabase) return;
    if (playersChannelRef.current) {
      supabase.removeChannel(playersChannelRef.current);
      playersChannelRef.current = null;
    }
    if (roomsChannelRef.current) {
      supabase.removeChannel(roomsChannelRef.current);
      roomsChannelRef.current = null;
    }
  };

  useEffect(() => {
    return () => cleanupSubscriptions();
  }, []);

  const fetchPlayers = async (roomId) => {
    if (!supabase) return;
    const { data, error } = await supabase
      .from('players')
      .select('*')
      .eq('room_id', roomId)
      .order('joined_at', { ascending: true });

    if (error) {
      console.error('fetchPlayers error:', error);
      return;
    }
    setPlayers(data || []);
  };

  const subscribeToPlayers = (roomId) => {
    if (!supabase) return;
    if (playersChannelRef.current) {
      supabase.removeChannel(playersChannelRef.current);
    }

    playersChannelRef.current = supabase
      .channel(`players-${roomId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'players', filter: `room_id=eq.${roomId}` },
        () => {
          fetchPlayers(roomId);
        }
      )
      .subscribe();
  };

  const subscribeToRoom = (roomId) => {
    if (!supabase) return;
    if (roomsChannelRef.current) {
      supabase.removeChannel(roomsChannelRef.current);
    }

    roomsChannelRef.current = supabase
      .channel(`rooms-${roomId}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'rooms', filter: `id=eq.${roomId}` },
        (payload) => {
          const updated = payload.new;
          setCurrentRoom(updated);
          setCurrentRound(updated.current_round || 1);

          if (updated.status === 'playing') {
            setScreen('playing');
          }
          if (updated.status === 'finished') {
            setScreen('final');
          }
        }
      )
      .subscribe();
  };

  const startGameplayLocally = () => {
    setScreen('playing');
    setGamePhase('picking');
    setPickedChits({});
    setRevealedRoles({});
    setPoliceGuess('');
    setRoundResult(null);
  };

  const assignRoles = async (roomId) => {
    if (!supabase) return false;
    const { data: list, error } = await supabase
      .from('players')
      .select('*')
      .eq('room_id', roomId)
      .order('joined_at', { ascending: true });

    if (error || !list || list.length < 3) return false;

    const roles = buildRoles(list.length);
    const updates = list.map((p, idx) =>
      supabase.from('players').update({ role: roles[idx] }).eq('id', p.id)
    );
    await Promise.all(updates);
    return true;
  };

  const createRoom = async (e) => {
    e.preventDefault();
    if (!supabase) return;
    if (!playerName.trim()) return;

    const code = generateRoomCode();

    // Create room first
    const { data: roomRows, error: roomError } = await supabase
      .from('rooms')
      .insert([{ room_code: code, host_id: '' }]) // temporary host_id, update after player insert
      .select()
      .single();

    if (roomError || !roomRows) {
      console.error('Error creating room:', roomError);
      alert('Could not create room');
      return;
    }

    // Insert host player
    const { data: playerRow, error: playerError } = await supabase
      .from('players')
      .insert([{ room_id: roomRows.id, name: playerName.trim(), role: null, score: 0 }])
      .select()
      .single();

    if (playerError || !playerRow) {
      console.error('Error creating host player:', playerError);
      alert('Could not add host player');
      return;
    }

    // Save host_id as actual players.id
    const { data: updatedRoom, error: updateRoomErr } = await supabase
      .from('rooms')
      .update({ host_id: String(playerRow.id), status: 'lobby', current_round: 1 })
      .eq('id', roomRows.id)
      .select()
      .single();

    if (updateRoomErr) {
      console.error('Error updating host:', updateRoomErr);
      alert('Could not finalize room');
      return;
    }

    setHostId(String(playerRow.id));
    setCurrentPlayerId(playerRow.id);
    setRoomCode(code);
    setCurrentRoom(updatedRoom);
    setCurrentRound(1);

    subscribeToPlayers(roomRows.id);
    subscribeToRoom(roomRows.id);
    await fetchPlayers(roomRows.id);

    setScreen('lobby');
  };

  const joinRoom = async (e) => {
    e.preventDefault();
    if (!supabase) return;
    if (!playerName.trim() || !roomCode.trim()) return;

    const code = roomCode.trim().toUpperCase();

    const { data: roomData, error: roomError } = await supabase
      .from('rooms')
      .select('*')
      .eq('room_code', code)
      .single();

    if (roomError || !roomData) {
      alert('Room not found');
      return;
    }

    if (roomData.status === 'finished') {
      alert('This game is already finished');
      return;
    }

    const { data: playerRow, error: playerError } = await supabase
      .from('players')
      .insert([{ room_id: roomData.id, name: playerName.trim(), role: null, score: 0 }])
      .select()
      .single();

    if (playerError || !playerRow) {
      console.error('joinRoom player insert error:', playerError);
      alert('Could not join room');
      return;
    }

    setCurrentPlayerId(playerRow.id);
    setCurrentRoom(roomData);
    setHostId(String(roomData.host_id));
    setRoomCode(roomData.room_code);
    setCurrentRound(roomData.current_round || 1);

    subscribeToPlayers(roomData.id);
    subscribeToRoom(roomData.id);
    await fetchPlayers(roomData.id);

    setScreen(roomData.status === 'playing' ? 'playing' : 'lobby');
  };

  const startGame = async () => {
    if (!supabase) return;
    if (!currentRoom?.id) return;
    if (players.length < 3) {
      alert('Need at least 3 players');
      return;
    }
    if (!isHost) return;

    const ok = await assignRoles(currentRoom.id);
    if (!ok) {
      alert('Could not assign roles');
      return;
    }

    const { error } = await supabase
      .from('rooms')
      .update({ status: 'playing', current_round: 1 })
      .eq('id', currentRoom.id);

    if (error) {
      console.error('startGame room update error:', error);
      alert('Could not start game');
      return;
    }

    await fetchPlayers(currentRoom.id);
    setCurrentRound(1);
    startGameplayLocally();
  };

  const pickChit = async () => {
    if (!currentRoom?.id || !currentPlayerId) return;
    if (pickedChits[currentPlayerId]) return;

    const updated = { ...pickedChits, [currentPlayerId]: true };
    setPickedChits(updated);

    if (Object.keys(updated).length === players.length) {
      setGamePhase('revealing');
    }
  };

  const revealRole = () => {
    if (!currentPlayerId) return;
    if (revealedRoles[currentPlayerId]) return;

    const updated = { ...revealedRoles, [currentPlayerId]: true };
    setRevealedRoles(updated);

    if (Object.keys(updated).length === players.length) {
      setGamePhase('guessing');
    }
  };

  const makeGuess = async () => {
    if (!supabase) return;
    if (!policePlayer || !kallaPlayer || policePlayer.id !== currentPlayerId || !policeGuess) return;

    const guessedPlayer = players.find((p) => p.name === policeGuess);
    const caught = guessedPlayer?.id === kallaPlayer.id;

    const scoreUpdates = {};
    players.forEach((p) => {
      scoreUpdates[p.id] = p.score || 0;
    });

    if (caught) {
      scoreUpdates[policePlayer.id] += 800;
      // kalla gets no extra if caught
    } else {
      scoreUpdates[policePlayer.id] += 400;
      scoreUpdates[kallaPlayer.id] += 800;
    }

    players.forEach((p) => {
      if (p.role !== 'police' && p.role !== 'kalla') {
        scoreUpdates[p.id] += 200;
      }
    });

    await Promise.all(
      Object.entries(scoreUpdates).map(([id, score]) =>
        supabase.from('players').update({ score }).eq('id', Number(id))
      )
    );

    setPlayers((prev) =>
      prev.map((p) => ({
        ...p,
        score: scoreUpdates[p.id] ?? p.score ?? 0
      }))
    );

    setRoundResult({
      caught,
      policeGuess: guessedPlayer?.name || 'No valid guess',
      kallaName: kallaPlayer.name
    });
    setGamePhase('scored');
  };

  const nextRound = async () => {
    if (!supabase) return;
    if (!currentRoom?.id || !isHost) return;

    if (currentRound >= TOTAL_ROUNDS) {
      await supabase.from('rooms').update({ status: 'finished' }).eq('id', currentRoom.id);
      setScreen('final');
      return;
    }

    const newRound = currentRound + 1;

    // assign fresh roles for next round
    const ok = await assignRoles(currentRoom.id);
    if (!ok) {
      alert('Could not start next round');
      return;
    }

    await supabase
      .from('rooms')
      .update({ status: 'playing', current_round: newRound })
      .eq('id', currentRoom.id);

    setCurrentRound(newRound);
    await fetchPlayers(currentRoom.id);
    startGameplayLocally();
  };

  const resetGame = async () => {
    if (!supabase) {
      cleanupSubscriptions();
      setScreen('welcome');
      return;
    }
    if (currentRoom?.id) {
      if (isHost) {
        await supabase.from('rooms').delete().eq('id', currentRoom.id);
      } else if (currentPlayerId) {
        await supabase.from('players').delete().eq('id', currentPlayerId);
      }
    }

    cleanupSubscriptions();

    setScreen('welcome');
    setRoomCode('');
    setPlayerName('');
    setHostId('');
    setCurrentPlayerId(null);
    setCurrentRoom(null);
    setPlayers([]);
    setCurrentRound(1);
    setGamePhase('picking');
    setPickedChits({});
    setRevealedRoles({});
    setPoliceGuess('');
    setRoundResult(null);
  };

  const copyRoomCode = async () => {
    try {
      await navigator.clipboard.writeText(roomCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch (e) {
      console.error(e);
    }
  };

  // ---------- UI ----------

  if (!supabase) {
    return (
      <div
        style={{
          minHeight: '100vh',
          padding: 32,
          fontFamily: 'system-ui, sans-serif',
          background: '#0f172a',
          color: '#e2e8f0',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <div style={{ maxWidth: 520 }}>
          <h1 style={{ fontSize: 28, marginBottom: 16 }}>Add Supabase configuration</h1>
          <p style={{ lineHeight: 1.6, marginBottom: 12, color: '#94a3b8' }}>
            The app needs your project URL and anon key. Without them it cannot start.
          </p>
          <p style={{ marginBottom: 8 }}>
            In folder{' '}
            <code style={{ background: '#1e293b', padding: '2px 8px', borderRadius: 4 }}>
              C:\Users\91948\Documents\kalla-police-game
            </code>{' '}
            create a file named <strong>.env</strong> with:
          </p>
          <pre
            style={{
              background: '#020617',
              padding: 16,
              borderRadius: 8,
              overflow: 'auto',
              fontSize: 13,
              border: '1px solid #334155',
            }}
          >
            {`VITE_SUPABASE_URL=https://xxxx.supabase.co
VITE_SUPABASE_ANON_KEY=your_anon_key_here`}
          </pre>
          <p style={{ marginTop: 16, lineHeight: 1.6, color: '#94a3b8' }}>
            Get both from Supabase → <strong>Project Settings</strong> → <strong>API</strong>. Then stop the dev server
            (Ctrl+C) and run <code style={{ background: '#1e293b', padding: '2px 6px' }}>npm run dev</code> again.
          </p>
        </div>
      </div>
    );
  }

  if (screen === 'welcome') {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
        <div className="max-w-md w-full">
          <div className="text-center mb-12">
            <h1 className="text-6xl font-black mb-2 tracking-tight">
              <span className="bg-gradient-to-r from-amber-400 via-red-500 to-pink-500 bg-clip-text text-transparent">
                KALLA
              </span>
            </h1>
            <h2 className="text-4xl font-black mb-4 tracking-tight">
              <span className="bg-gradient-to-r from-blue-400 via-cyan-400 to-teal-400 bg-clip-text text-transparent">
                POLICE
              </span>
            </h2>
            <p className="text-slate-400 text-sm font-medium">Find the thief. Hide your secrets.</p>
          </div>

          <div className="space-y-3">
            <button
              onClick={() => setScreen('create')}
              className="w-full bg-gradient-to-r from-red-600 to-pink-600 hover:from-red-700 hover:to-pink-700 text-white font-bold py-4 rounded-xl transition-all transform hover:scale-105 active:scale-95 flex items-center justify-center gap-3"
            >
              <Play size={20} /> Host Game
            </button>
            <button
              onClick={() => setScreen('join')}
              className="w-full bg-gradient-to-r from-blue-600 to-cyan-600 hover:from-blue-700 hover:to-cyan-700 text-white font-bold py-4 rounded-xl transition-all transform hover:scale-105 active:scale-95 flex items-center justify-center gap-3"
            >
              <Users size={20} /> Join Game
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (screen === 'create') {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
        <div className="max-w-md w-full">
          <h1 className="text-3xl font-bold mb-8">Host Game</h1>
          <form onSubmit={createRoom} className="space-y-6">
            <div>
              <label className="block text-sm font-medium mb-2">Your Name</label>
              <input
                type="text"
                value={playerName}
                onChange={(e) => setPlayerName(e.target.value)}
                placeholder="Enter your name"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-4 py-3 text-white placeholder-slate-500 focus:outline-none focus:border-red-500"
              />
            </div>
            <button
              type="submit"
              disabled={!playerName.trim()}
              className="w-full bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold py-3 rounded-lg transition-all"
            >
              Create Room
            </button>
          </form>
          <button
            onClick={() => {
              setScreen('welcome');
              setPlayerName('');
            }}
            className="w-full mt-4 text-slate-400 hover:text-slate-300"
          >
            Back
          </button>
        </div>
      </div>
    );
  }

  if (screen === 'join') {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
        <div className="max-w-md w-full">
          <h1 className="text-3xl font-bold mb-8">Join Game</h1>
          <form onSubmit={joinRoom} className="space-y-6">
            <div>
              <label className="block text-sm font-medium mb-2">Room Code</label>
              <input
                type="text"
                value={roomCode}
                onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
                placeholder="XXXXXX"
                maxLength={6}
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-4 py-3 text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 text-center text-xl tracking-widest font-mono"
              />
            </div>
            <div>
              <label className="block text-sm font-medium mb-2">Your Name</label>
              <input
                type="text"
                value={playerName}
                onChange={(e) => setPlayerName(e.target.value)}
                placeholder="Enter your name"
                className="w-full bg-slate-800 border border-slate-700 rounded-lg px-4 py-3 text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
              />
            </div>
            <button
              type="submit"
              disabled={!playerName.trim() || !roomCode.trim()}
              className="w-full bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold py-3 rounded-lg transition-all"
            >
              Join Room
            </button>
          </form>
          <button
            onClick={() => {
              setScreen('welcome');
              setPlayerName('');
              setRoomCode('');
            }}
            className="w-full mt-4 text-slate-400 hover:text-slate-300"
          >
            Back
          </button>
        </div>
      </div>
    );
  }

  if (screen === 'lobby') {
    return (
      <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6">
        <div className="max-w-2xl mx-auto">
          <div className="mb-8">
            <h1 className="text-3xl font-bold mb-4">Game Lobby</h1>
            <div className="bg-slate-800/50 backdrop-blur p-4 rounded-xl border border-slate-700">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-slate-400 text-sm mb-1">Room Code</p>
                  <p className="text-2xl font-mono font-bold text-red-400">{roomCode}</p>
                </div>
                <button
                  onClick={copyRoomCode}
                  className="bg-slate-700 hover:bg-slate-600 p-3 rounded-lg transition-all"
                  title="Copy room code"
                >
                  <Copy size={20} />
                </button>
              </div>
              {copied && <p className="text-green-400 text-sm mt-2">Copied!</p>}
            </div>
          </div>

          <div className="mb-8">
            <h2 className="text-xl font-bold mb-4">Players ({players.length})</h2>
            <div className="space-y-3">
              {players.map((player, idx) => (
                <div
                  key={player.id}
                  className="bg-slate-800/50 backdrop-blur p-4 rounded-xl border border-slate-700 flex items-center justify-between"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-10 h-10 bg-gradient-to-br from-amber-400 to-red-500 rounded-full flex items-center justify-center font-bold">
                      {idx + 1}
                    </div>
                    <div>
                      <p className="font-bold">{player.name}</p>
                      {String(player.id) === String(hostId) && <p className="text-xs text-amber-400">Host</p>}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {isHost && players.length >= 3 && (
            <button
              onClick={startGame}
              className="w-full bg-gradient-to-r from-green-600 to-emerald-600 hover:from-green-700 hover:to-emerald-700 text-white font-bold py-3 rounded-lg transition-all mb-4"
            >
              Start Game ({players.length} players)
            </button>
          )}

          <button
            onClick={resetGame}
            className="w-full text-slate-400 hover:text-slate-300 py-2 flex items-center justify-center gap-2"
          >
            <LogOut size={16} /> Leave Game
          </button>
        </div>
      </div>
    );
  }

  if (screen === 'playing') {
    if (gamePhase === 'picking') {
      return (
        <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
          <div className="max-w-md w-full text-center">
            <h1 className="text-4xl font-bold mb-2">Round {currentRound}</h1>
            <p className="text-slate-400 mb-8">Pick your chit!</p>

            <button
              onClick={pickChit}
              disabled={!!pickedChits[currentPlayerId]}
              className={`w-full py-12 rounded-2xl font-bold text-2xl transition-all transform mb-6 ${
                pickedChits[currentPlayerId]
                  ? 'bg-slate-700 text-slate-400 cursor-not-allowed'
                  : 'bg-gradient-to-br from-amber-500 to-orange-600 hover:from-amber-600 hover:to-orange-700 text-white hover:scale-105 active:scale-95'
              }`}
            >
              {pickedChits[currentPlayerId] ? '✓ Picked' : 'Pick Chit'}
            </button>

            <p className="text-sm text-slate-400">
              {Object.keys(pickedChits).length}/{players.length} players picked
            </p>
          </div>
        </div>
      );
    }

    if (gamePhase === 'revealing') {
      return (
        <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
          <div className="max-w-md w-full text-center">
            <h1 className="text-4xl font-bold mb-2">Your Role</h1>
            <p className="text-slate-400 mb-8">Tap to reveal</p>

            {!revealedRoles[currentPlayerId] ? (
              <button
                onClick={revealRole}
                className="w-full py-12 rounded-2xl font-bold text-2xl bg-gradient-to-br from-blue-500 to-purple-600 hover:from-blue-600 hover:to-purple-700 text-white hover:scale-105 active:scale-95 transition-all transform mb-6"
              >
                Tap to Reveal
              </button>
            ) : (
              <div className="w-full py-12 rounded-2xl font-bold text-3xl bg-gradient-to-br from-slate-700 to-slate-800 border-2 border-slate-600 mb-6">
                {currentPlayer?.role === 'police' && 'POLICE'}
                {currentPlayer?.role === 'kalla' && 'KALLA'}
                {currentPlayer?.role === 'civilian' && 'CIVILIAN'}
              </div>
            )}

            <p className="text-sm text-slate-400">
              {Object.keys(revealedRoles).length}/{players.length} revealed
            </p>
          </div>
        </div>
      );
    }

    if (gamePhase === 'guessing' && policePlayer?.id === currentPlayerId) {
      return (
        <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
          <div className="max-w-md w-full">
            <h1 className="text-4xl font-bold mb-2 text-center">You are the Police!</h1>
            <p className="text-slate-400 text-center mb-8">Who is the Kalla?</p>

            <div className="space-y-3 mb-6">
              {players
                .filter((p) => p.id !== currentPlayerId)
                .map((player) => (
                  <button
                    key={player.id}
                    onClick={() => setPoliceGuess(player.name)}
                    className={`w-full py-4 rounded-lg font-bold transition-all ${
                      policeGuess === player.name
                        ? 'bg-red-600 text-white'
                        : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                    }`}
                  >
                    {player.name}
                  </button>
                ))}
            </div>

            <button
              onClick={makeGuess}
              disabled={!policeGuess}
              className="w-full bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white font-bold py-3 rounded-lg transition-all"
            >
              Make Guess
            </button>
          </div>
        </div>
      );
    }

    if (gamePhase === 'guessing') {
      return (
        <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
          <div className="max-w-md w-full text-center">
            <h1 className="text-2xl font-bold mb-4">Police is guessing...</h1>
            <div className="bg-slate-800/50 p-8 rounded-xl border border-slate-700">
              <p className="text-slate-400 mb-4">
                Waiting for <strong>{policePlayer?.name}</strong>
              </p>
            </div>
          </div>
        </div>
      );
    }

    if (gamePhase === 'scored') {
      return (
        <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-950 text-white p-6">
          <div className="max-w-2xl mx-auto">
            <h1 className="text-4xl font-bold mb-8 text-center">{roundResult?.caught ? 'Caught!' : 'Escaped!'}</h1>

            <div className="bg-slate-800/50 p-6 rounded-xl border border-slate-700 mb-8">
              <p className="text-slate-400 text-sm mb-2">Police guessed</p>
              <p className="text-2xl font-bold">{roundResult?.policeGuess}</p>
              <p className="text-slate-400 text-sm mt-4 mb-2">Was actually</p>
              <p className="text-2xl font-bold text-red-400">{roundResult?.kallaName}</p>
            </div>

            <div className="space-y-2 mb-8">
              <h2 className="text-xl font-bold mb-4">Scores</h2>
              {[...players]
                .sort((a, b) => (b.score || 0) - (a.score || 0))
                .map((player, idx) => (
                  <div
                    key={player.id}
                    className="bg-slate-800/50 p-4 rounded-lg flex items-center justify-between border border-slate-700"
                  >
                    <div className="flex items-center gap-3">
                      <span className="text-lg font-bold w-8">{idx + 1}</span>
                      <span className="font-bold">{player.name}</span>
                    </div>
                    <span className="text-yellow-400 font-bold text-lg">{player.score || 0} pts</span>
                  </div>
                ))}
            </div>

            {isHost && (
              <button
                onClick={nextRound}
                className="w-full bg-green-600 hover:bg-green-700 text-white font-bold py-3 rounded-lg"
              >
                {currentRound < TOTAL_ROUNDS ? 'Next Round' : 'See Final Results'}
              </button>
            )}
          </div>
        </div>
      );
    }
  }

  // final
  const sortedPlayers = [...players].sort((a, b) => (b.score || 0) - (a.score || 0));
  const winner = sortedPlayers[0];

  return (
    <div className="min-h-screen bg-gradient-to-br from-amber-950 via-slate-900 to-slate-950 text-white p-6 flex items-center justify-center">
      <div className="max-w-2xl w-full">
        <div className="text-center mb-12">
          <div className="text-6xl mb-4">🏆</div>
          <h1 className="text-5xl font-black bg-gradient-to-r from-amber-400 to-yellow-500 bg-clip-text text-transparent mb-2">
            GAME OVER
          </h1>
          <p className="text-2xl font-bold mb-2">Winner</p>
          <p className="text-4xl font-black text-amber-400">{winner?.name}</p>
          <p className="text-xl text-amber-300 mt-2">{winner?.score || 0} Points</p>
        </div>

        <div className="space-y-3 mb-8">
          {sortedPlayers.map((player, idx) => (
            <div
              key={player.id}
              className="bg-gradient-to-r from-slate-800 to-slate-900 p-6 rounded-xl border border-slate-700 flex items-center justify-between"
            >
              <div className="flex items-center gap-4">
                <div className="text-3xl">
                  {idx === 0 && '🥇'}
                  {idx === 1 && '🥈'}
                  {idx === 2 && '🥉'}
                  {idx > 2 && `${idx + 1}.`}
                </div>
                <div>
                  <p className="font-bold text-lg">{player.name}</p>
                  <p className="text-slate-400 text-sm">Player</p>
                </div>
              </div>
              <div className="text-right">
                <p className="text-2xl font-bold text-yellow-400">{player.score || 0}</p>
                <p className="text-slate-400 text-sm">points</p>
              </div>
            </div>
          ))}
        </div>

        <button
          onClick={resetGame}
          className="w-full bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 text-white font-bold py-4 rounded-lg transition-all mb-3 flex items-center justify-center gap-2"
        >
          <RefreshCw size={20} /> Play Again
        </button>
        <button onClick={() => setScreen('welcome')} className="w-full text-slate-400 hover:text-slate-300 py-3">
          Back to Home
        </button>
      </div>
    </div>
  );
}