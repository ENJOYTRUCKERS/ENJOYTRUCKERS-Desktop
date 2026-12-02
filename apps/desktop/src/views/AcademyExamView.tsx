import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Clock,
  Cpu,
  Eye,
  Gauge,
  GraduationCap,
  LogOut,
  MicOff,
  MonitorOff,
  ParkingSquare,
  RefreshCw,
  RotateCcw,
  Route,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Stethoscope,
  UploadCloud,
  Video,
  Volume2,
  XCircle,
} from "lucide-react";
import type {
  AcademyEnvironmentReport,
  AcademyExamStatusResponse,
  AcademyLiveStats,
  Ets2WindowProbe,
  GameAudioCaptureInfo,
  GameAudioPcmChunk,
  NativeRecordingInfo,
  OverlayState,
  RecordingQualityPreset,
  SystemRecordingProfile,
  TelemetryData,
} from "../types/tachograph";

interface AcademyExamViewProps {
  portalUrl: string;
  telemetryToken: string;
  telemetry: TelemetryData;
  isGameConnected: boolean;
  isTraineeOnly?: boolean;
  isTestMode?: boolean;
  driverName?: string;
  traineeId?: string;
  onOpenDiagnostics?: () => void;
  onSwitchAccount?: () => void;
  onExitTestMode?: () => void;
  onOverlayChange?: (next: OverlayState) => void;
  onBack: () => void;
}

interface TelemetryStopResult {
  stats: AcademyLiveStats;
  movingIntervals: { startSec: number; endSec: number }[];
  traceGzipBase64: string;
}

interface UploadProgressPayload {
  examId: string;
  phase: string;
  chunkIndex: number;
  totalChunks: number;
  uploadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBytesPerSec?: number;
  etaSec?: number;
  concurrency?: number;
}

interface LiveAiEvent {
  elapsedSec: number;
  timestampLabel: string;
  modelUsed: string;
  inAcademy: boolean;
  scenarioLikelyFinalExam: boolean;
  detectedScenario?: "part1" | "part2" | "other" | "unknown";
  cameraType: "interior" | "lean_out" | "exterior" | "menu" | "unknown";
  cameraViolation: boolean;
  clearScreenDetected: boolean;
  scenarioFailedDetected?: boolean;
  shortMessage: string;
  isMovingNow: boolean;
  speedKmh: number;
}

type ScenarioKey = "part1" | "part2";
type ExamStep = "ready" | "recording" | "uploading" | "done" | "error";

const STEP_ITEMS: { id: ExamStep; label: string }[] = [
  { id: "ready", label: "準備" },
  { id: "recording", label: "試験中" },
  { id: "uploading", label: "提出" },
  { id: "done", label: "完了" },
];

const SCENARIO_DEFS: {
  key: ScenarioKey;
  title: string;
  subtitle: string;
  goalsLabel: string;
}[] = [
  {
    key: "part1",
    title: "最終試験 (その 1)",
    subtitle: "トレーラー接続・道路走行・坂道",
    goalsLabel: "全8課題",
  },
  {
    key: "part2",
    title: "最終試験 (その 2)",
    subtitle: "オフセット・斜め駐車・縦列駐車",
    goalsLabel: "全9課題",
  },
];

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function formatMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.0 MB";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatEta(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "まもなく完了";
  const s = Math.ceil(sec);
  if (s < 60) return `残り約 ${s}秒`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `残り約 ${m}分 ${rem}秒`;
}

function decodePcm16Base64ToFloat32(b64Str: string, channels: number): Float32Array[] {
  const binStr = atob(b64Str);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const totalSamples = Math.floor(len / 2);
  const frameCount = Math.floor(totalSamples / channels);
  const chArrays: Float32Array[] = Array.from(
    { length: channels },
    () => new Float32Array(frameCount)
  );
  for (let f = 0; f < frameCount; f++) {
    for (let ch = 0; ch < channels; ch++) {
      const idx = (f * channels + ch) * 2;
      const sample = view.getInt16(idx, true);
      chArrays[ch][f] = sample / 32768.0;
    }
  }
  return chArrays;
}

export const AcademyExamView: React.FC<AcademyExamViewProps> = ({
  portalUrl,
  telemetryToken,
  telemetry,
  isGameConnected,
  isTraineeOnly = false,
  isTestMode = false,
  driverName = "研修生",
  traineeId = "",
  onOpenDiagnostics,
  onSwitchAccount,
  onExitTestMode,
  onOverlayChange,
  onBack,
}) => {
  const [step, setStep] = useState<ExamStep>("ready");
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [envReport, setEnvReport] = useState<AcademyEnvironmentReport | null>(null);
  const [recordingProfile, setRecordingProfile] = useState<SystemRecordingProfile | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string>("standard_720p30");
  const [portalStatus, setPortalStatus] = useState<AcademyExamStatusResponse | null>(null);
  const [windowProbe, setWindowProbe] = useState<Ets2WindowProbe | null>(null);
  const [nativeFallbackNotice, setNativeFallbackNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Active recording session state
  const [activeExamId, setActiveExamId] = useState<string>("");
  const [activeExamCode, setActiveExamCode] = useState<string>("");
  const [liveStats, setLiveStats] = useState<AcademyLiveStats | null>(null);
  const [liveAiLatest, setLiveAiLatest] = useState<LiveAiEvent | null>(null);
  const [liveAiViolationCount, setLiveAiViolationCount] = useState<number>(0);
  const [activeScenario, setActiveScenario] = useState<ScenarioKey | null>(null);
  const [clearedScenarios, setClearedScenarios] = useState<{ part1: boolean; part2: boolean }>({
    part1: false,
    part2: false,
  });
  const [uploadProgress, setUploadProgress] = useState<UploadProgressPayload | null>(null);

  // Pending retry state if upload failed
  const [pendingUploadArgs, setPendingUploadArgs] = useState<{
    examId: string;
    fileName: string;
    mimeType: string;
    completePayloadJson: string;
  } | null>(null);

  const captureModeRef = useRef<"native_wgc" | "display_media">("display_media");
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const finishRef = useRef<() => Promise<void>>(async () => {});
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const captureVideoRef = useRef<HTMLVideoElement | null>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveAiEventsRef = useRef<LiveAiEvent[]>([]);
  const liveCheckBusyRef = useRef<boolean>(false);
  const lastLiveCheckMsRef = useRef<number>(0);
  const hadMovedForLiveRef = useRef<boolean>(false);
  const latestMotionRef = useRef<{ speedKmh: number; gear: number; isMovingNow: boolean }>({
    speedKmh: 0,
    gear: 0,
    isMovingNow: false,
  });
  const audioCtxRef = useRef<AudioContext | null>(null);
  const nextAudioTimeRef = useRef<number>(0);
  const pcmUnlistenRef = useRef<UnlistenFn | null>(null);
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const recordingStartMsRef = useRef<number>(0);
  const recordingDimsRef = useRef<{
    width: number;
    height: number;
    hasAudio: boolean;
    mimeType: string;
    ext: string;
  }>({
    width: 1280,
    height: 720,
    hasAudio: true,
    mimeType: "video/webm",
    ext: "webm",
  });

  const activePreset: RecordingQualityPreset = useMemo(() => {
    const list = recordingProfile?.presets || [];
    return (
      list.find((p) => p.id === selectedPresetId) ||
      list[0] || {
        id: "standard_720p30",
        label: "軽量・高速送信 (720p / 30fps)",
        width: 1280,
        height: 720,
        fps: 30,
        videoBitrateBps: 1_800_000,
        description: "最速アップロード向け",
      }
    );
  }, [recordingProfile, selectedPresetId]);

  const emptyWindowProbe = useCallback(
    (): Ets2WindowProbe => ({
      found: false,
      pid: null,
      processName: null,
      title: null,
      width: 0,
      height: 0,
      nativeSupported: false,
      hdrEnabled: false,
      sdrWhiteNits: 80,
    }),
    []
  );

  const refreshDiagnostics = useCallback(async () => {
    setLoadingStatus(true);
    setErrorMsg(null);
    try {
      const [env, profile, probe] = await Promise.all([
        invoke<AcademyEnvironmentReport>("inspect_academy_environment"),
        invoke<SystemRecordingProfile>("detect_recording_profile"),
        invoke<Ets2WindowProbe>("probe_ets2_window").catch(emptyWindowProbe),
      ]);
      setEnvReport(env);
      setRecordingProfile(profile);
      setWindowProbe(probe);
      setSelectedPresetId((prev) =>
        prev === "standard_720p30" || !profile.presets.some((p) => p.id === prev)
          ? profile.recommendedPresetId
          : prev
      );

      if (!telemetryToken) {
        setErrorMsg("デジタコの認証トークンが未設定です。ログインしてください。");
        return;
      }

      const res = await fetch(
        `${portalUrl}/api/desktop/academy-exam/status${isTestMode ? "?testMode=1" : ""}`,
        {
          headers: {
            Authorization: `Bearer ${telemetryToken}`,
          },
        }
      );
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data?.error || "ポータル受験資格の確認に失敗しました。");
      } else {
        setPortalStatus(data as AcademyExamStatusResponse);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || "環境診断中にエラーが発生しました。");
    } finally {
      setLoadingStatus(false);
    }
  }, [portalUrl, telemetryToken, isTestMode, emptyWindowProbe]);

  useEffect(() => {
    refreshDiagnostics();
  }, [refreshDiagnostics]);

  // Poll live stats while recording
  useEffect(() => {
    if (step !== "recording") return;
    const timer = setInterval(() => {
      invoke<AcademyLiveStats>("get_academy_exam_live_stats")
        .then((s) => setLiveStats(s))
        .catch(() => {});
    }, 500);
    return () => clearInterval(timer);
  }, [step]);

  useEffect(() => {
    const spd = Math.abs(telemetry.speed || 0);
    const moving = Boolean(liveStats?.isMovingNow) || spd > 0.5;
    if (moving) hadMovedForLiveRef.current = true;
    latestMotionRef.current = {
      speedKmh: spd,
      gear: Math.round(telemetry.gear || 0),
      isMovingNow: moving,
    };
  }, [telemetry.speed, telemetry.gear, liveStats?.isMovingNow]);

  // Hybrid Layer 1: Periodic lightweight frame inspection with Flash Lite chain
  useEffect(() => {
    if (step !== "recording" || !activeExamId || !telemetryToken) return;

    const timer = setInterval(() => {
      if (liveCheckBusyRef.current) return;
      if (liveAiEventsRef.current.length >= 150) return;

      const nowMs = Date.now();
      const elapsedSec = Math.max(0, Math.round((nowMs - recordingStartMsRef.current) / 1000));
      const sinceLastMs = nowMs - lastLiveCheckMsRef.current;
      const motion = latestMotionRef.current;

      const isInitialCheck = liveAiEventsRef.current.length === 0 && elapsedSec >= 3;
      const isMovingCheck = motion.isMovingNow && sinceLastMs >= 8000;
      const isStationaryAfterMove =
        !motion.isMovingNow && hadMovedForLiveRef.current && sinceLastMs >= 8000;
      const isHeartbeatCheck = sinceLastMs >= 20000;

      if (!isInitialCheck && !isMovingCheck && !isStationaryAfterMove && !isHeartbeatCheck) {
        return;
      }

      liveCheckBusyRef.current = true;
      lastLiveCheckMsRef.current = nowMs;

      void (async () => {
        try {
          let imageBase64 = "";
          if (captureModeRef.current === "native_wgc") {
            imageBase64 = await invoke<string>("capture_native_academy_frame");
          } else {
            const vid = captureVideoRef.current;
            if (!vid || vid.readyState < 2 || vid.videoWidth <= 0 || vid.videoHeight <= 0) {
              return;
            }
            let canvas = captureCanvasRef.current;
            if (!canvas) {
              canvas = document.createElement("canvas");
              canvas.width = 640;
              canvas.height = 360;
              captureCanvasRef.current = canvas;
            }
            const ctx = canvas.getContext("2d");
            if (!ctx) return;

            ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
            imageBase64 = canvas.toDataURL("image/jpeg", 0.65);
          }

          if (!imageBase64) return;

          const r = await fetch(`${portalUrl}/api/desktop/academy-exam/${activeExamId}/live-check`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${telemetryToken}`,
            },
            body: JSON.stringify({
              imageBase64,
              mimeType: "image/jpeg",
              elapsedSec,
              isMovingNow: motion.isMovingNow,
              speedKmh: motion.speedKmh,
              gear: motion.gear,
            }),
          });
          if (!r.ok) return;
          const data = await r.json();
          if (data?.success && data?.event) {
            const ev = data.event as LiveAiEvent;
            liveAiEventsRef.current = [...liveAiEventsRef.current, ev];
            setLiveAiLatest(ev);

            if (ev.detectedScenario === "part1" || ev.detectedScenario === "part2") {
              const key: ScenarioKey = ev.detectedScenario;
              setActiveScenario(key);
              if (
                ev.clearScreenDetected &&
                !ev.scenarioFailedDetected &&
                ev.scenarioLikelyFinalExam &&
                hadMovedForLiveRef.current
              ) {
                setClearedScenarios((prev) => ({ ...prev, [key]: true }));
              }
            }
            if (ev.cameraViolation) {
              setLiveAiViolationCount((c) => c + 1);
            }
          }
        } catch {
          // ignore transient live check failures
        } finally {
          liveCheckBusyRef.current = false;
        }
      })();
    }, 1500);

    return () => clearInterval(timer);
  }, [step, activeExamId, portalUrl, telemetryToken]);

  useEffect(() => {
    if (step !== "recording") return;
    const unlistenPromise = listen("academy_native_capture_closed", () => {
      if (captureModeRef.current === "native_wgc") {
        void finishRef.current();
      }
    });
    return () => {
      unlistenPromise.then((u) => u()).catch(() => {});
    };
  }, [step]);

  // Listen to upload progress from Rust
  useEffect(() => {
    const unlistenPromise = listen<UploadProgressPayload>("academy_upload_progress", (ev) => {
      setUploadProgress(ev.payload);
    });
    return () => {
      unlistenPromise.then((u) => u()).catch(() => {});
    };
  }, []);

  const cleanupAudioAndTracks = useCallback(async () => {
    if (pcmUnlistenRef.current) {
      try {
        pcmUnlistenRef.current();
      } catch {
        // ignore
      }
      pcmUnlistenRef.current = null;
    }
    await invoke("stop_game_audio_capture").catch(() => {});
    if (audioCtxRef.current) {
      try {
        await audioCtxRef.current.close();
      } catch {
        // ignore
      }
      audioCtxRef.current = null;
    }
    if (mediaStreamRef.current) {
      for (const track of mediaStreamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      mediaStreamRef.current = null;
    }
    if (captureVideoRef.current) {
      try {
        captureVideoRef.current.srcObject = null;
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      void cleanupAudioAndTracks();
    };
  }, [cleanupAudioAndTracks]);

  const restoreOverlay = async () => {
    try {
      const next = await invoke<OverlayState>("set_overlay_mode", {
        enabled: false,
        clickThrough: false,
        alwaysOnTop: false,
        opacity: 0.92,
      });
      onOverlayChange?.(next);
    } catch {
      // ignore
    }
  };

  const abortStartedExamSilently = async (examId: string, reason: string) => {
    try {
      await fetch(`${portalUrl}/api/desktop/academy-exam/${examId}/abort`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${telemetryToken}`,
        },
        body: JSON.stringify({ durationSec: 0, reason }),
      });
    } catch {
      // ignore
    }
  };

  const resetLiveTrackers = () => {
    liveAiEventsRef.current = [];
    setLiveAiLatest(null);
    setLiveAiViolationCount(0);
    setActiveScenario(null);
    setClearedScenarios({ part1: false, part2: false });
    lastLiveCheckMsRef.current = 0;
    hadMovedForLiveRef.current = false;
  };

  const handleStartExam = async () => {
    if (!telemetryToken) {
      setErrorMsg("認証トークンがありません。再認証を行ってください。");
      return;
    }
    setErrorMsg(null);
    setNativeFallbackNotice(null);

    try {
      const [freshEnv, freshProfile, freshProbe] = await Promise.all([
        invoke<AcademyEnvironmentReport>("inspect_academy_environment"),
        invoke<SystemRecordingProfile>("detect_recording_profile"),
        invoke<Ets2WindowProbe>("probe_ets2_window").catch(emptyWindowProbe),
      ]);
      setEnvReport(freshEnv);
      setRecordingProfile(freshProfile);
      setWindowProbe(freshProbe);

      if (!isTestMode && !freshEnv.modsClean) {
        setErrorMsg(
          `ETS2に有効なMODが ${freshEnv.activeModsCount} 件検出されました。すべて無効化してから再診断してください。`
        );
        return;
      }

      if (!freshProfile.gameRunning) {
        setErrorMsg(
          "ETS2 が起動していません。ゲームを起動してから「再診断」を押してください。"
        );
        return;
      }

      const prereqVerified =
        freshEnv.prereqBooksVerifiedLocal ||
        (portalStatus?.steamAcademy1CompletedCount ?? 0) >= 4;
      const prereqSource = freshEnv.prereqBooksVerifiedLocal
        ? "sii_local"
        : (portalStatus?.steamAcademy1CompletedCount ?? 0) >= 4
        ? "steam_achievements"
        : "unverified";

      // 案1優先: Windows Graphics Capture + Media Foundation による ETS2 ウィンドウ自動捕捉
      if (freshProbe.nativeSupported && freshProbe.found) {
        const initWidth = freshProbe.width || activePreset.width;
        const initHeight = freshProbe.height || activePreset.height;

        const startRes = await fetch(`${portalUrl}/api/desktop/academy-exam/start`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${telemetryToken}`,
          },
          body: JSON.stringify({
            testMode: Boolean(isTestMode),
            modsClean: freshEnv.modsClean,
            activeModsCount: freshEnv.activeModsCount,
            activeMods: freshEnv.activeMods,
            prereqBooksVerified: prereqVerified,
            prereqSource,
            siiBeforeHash: freshEnv.siiHash,
            siiBeforeMtime: freshEnv.siiMtime,
            videoHasAudio: true,
            videoWidth: initWidth,
            videoHeight: initHeight,
          }),
        });

        const startData = await startRes.json();
        if (!startRes.ok || !startData?.submissionId) {
          setErrorMsg(startData?.error || "試験セッションの開始に失敗しました。");
          return;
        }

        const examId: string = startData.submissionId;
        const examCode: string = startData.examCode;

        try {
          const nativeInfo = await invoke<NativeRecordingInfo>(
            "start_native_academy_recording",
            {
              examId,
              fps: activePreset.fps,
              videoBitrateBps: activePreset.videoBitrateBps,
            }
          );

          captureModeRef.current = "native_wgc";
          recordingDimsRef.current = {
            width: nativeInfo.width,
            height: nativeInfo.height,
            hasAudio: true,
            mimeType: "video/mp4",
            ext: "mp4",
          };
          setActiveExamId(examId);
          setActiveExamCode(examCode);

          await invoke("start_academy_exam_telemetry", { examId });

          resetLiveTrackers();
          recordingStartMsRef.current = Date.now();
          setStep("recording");

          try {
            const nextOv = await invoke<OverlayState>("set_overlay_mode", {
              enabled: true,
              clickThrough: false,
              alwaysOnTop: true,
              opacity: 0.9,
            });
            onOverlayChange?.(nextOv);
          } catch {
            // ignore
          }
          return;
        } catch (nativeErr: any) {
          await abortStartedExamSilently(examId, "自動捕捉起動失敗のためフォールバック切替");
          setNativeFallbackNotice(
            `自動捕捉が利用できなかったため手動選択に切り替えました（ETS2 をボーダーレス表示にすると自動で捕捉できます）: ${
              nativeErr?.message || String(nativeErr)
            }`
          );
        }
      }

      // フォールバック: WASAPI Loopback + getDisplayMedia
      captureModeRef.current = "display_media";

      const audioInfo = await invoke<GameAudioCaptureInfo>("start_game_audio_capture");
      const audioCtx = new AudioContext({ sampleRate: audioInfo.sampleRate || 48000 });
      if (audioCtx.state === "suspended") {
        await audioCtx.resume();
      }
      const destNode = audioCtx.createMediaStreamDestination();
      nextAudioTimeRef.current = audioCtx.currentTime;
      audioCtxRef.current = audioCtx;

      const unlistenPcm = await listen<GameAudioPcmChunk>("academy_game_audio_pcm", (ev) => {
        const ctx = audioCtxRef.current;
        if (!ctx || ctx.state === "closed") return;
        const { sampleRate, channels, pcm16Base64 } = ev.payload;
        const chArrays = decodePcm16Base64ToFloat32(pcm16Base64, channels);
        const frameLen = chArrays[0]?.length || 0;
        if (frameLen === 0) return;

        const audioBuf = ctx.createBuffer(channels, frameLen, sampleRate);
        for (let ch = 0; ch < channels; ch++) {
          audioBuf.getChannelData(ch).set(chArrays[ch]);
        }
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        src.connect(destNode);

        const nowT = ctx.currentTime;
        if (nextAudioTimeRef.current < nowT) {
          nextAudioTimeRef.current = nowT + 0.02;
        }
        src.start(nextAudioTimeRef.current);
        nextAudioTimeRef.current += audioBuf.duration;
      });
      pcmUnlistenRef.current = unlistenPcm;

      let displayStream: MediaStream;
      try {
        displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            width: { ideal: activePreset.width },
            height: { ideal: activePreset.height },
            frameRate: { ideal: activePreset.fps },
            displaySurface: "window",
          },
          audio: false,
        });
      } catch (dispErr: any) {
        await cleanupAudioAndTracks();
        setErrorMsg(
          dispErr?.name === "NotAllowedError"
            ? "画面共有がキャンセルされました。"
            : dispErr?.message || "画面映像の取得に失敗しました。"
        );
        return;
      }

      const videoTrack = displayStream.getVideoTracks()[0];
      const trackLabel = String(videoTrack?.label || "");
      const looksHumanOtherApp =
        Boolean(trackLabel) &&
        !trackLabel.startsWith("window:") &&
        !trackLabel.startsWith("screen:") &&
        !/euro truck simulator|american truck simulator/i.test(trackLabel);
      if (!isTestMode && looksHumanOtherApp) {
        displayStream.getTracks().forEach((t) => t.stop());
        await cleanupAudioAndTracks();
        setErrorMsg(
          `選択された画面「${trackLabel}」は ETS2 ではありません。Euro Truck Simulator 2 ウィンドウを選択してください。`
        );
        return;
      }

      const settings = videoTrack?.getSettings?.() || {};
      const width = Number(settings.width) || activePreset.width;
      const height = Number(settings.height) || activePreset.height;

      if (
        !isTestMode &&
        ((settings.width && settings.width < 1152) ||
          (settings.height && settings.height < 640))
      ) {
        displayStream.getTracks().forEach((t) => t.stop());
        await cleanupAudioAndTracks();
        setErrorMsg(
          `取得された解像度 (${width}x${height}) が最低要件 (720p) 未満です。ETS2 を 1280x720 以上で表示して再試行してください。`
        );
        return;
      }

      const startRes = await fetch(`${portalUrl}/api/desktop/academy-exam/start`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${telemetryToken}`,
        },
        body: JSON.stringify({
          testMode: Boolean(isTestMode),
          modsClean: freshEnv.modsClean,
          activeModsCount: freshEnv.activeModsCount,
          activeMods: freshEnv.activeMods,
          prereqBooksVerified: prereqVerified,
          prereqSource,
          siiBeforeHash: freshEnv.siiHash,
          siiBeforeMtime: freshEnv.siiMtime,
          videoHasAudio: true,
          videoWidth: width,
          videoHeight: height,
        }),
      });

      const startData = await startRes.json();
      if (!startRes.ok || !startData?.submissionId) {
        displayStream.getTracks().forEach((t) => t.stop());
        await cleanupAudioAndTracks();
        setErrorMsg(startData?.error || "試験セッションの開始に失敗しました。");
        return;
      }

      const examId: string = startData.submissionId;
      const examCode: string = startData.examCode;

      const combinedStream = new MediaStream([
        videoTrack,
        ...destNode.stream.getAudioTracks(),
      ]);

      const preferredTypes = [
        "video/webm;codecs=vp9,opus",
        "video/webm;codecs=vp8,opus",
        "video/webm",
        "video/mp4",
      ];
      const mimeType =
        preferredTypes.find((t) => MediaRecorder.isTypeSupported(t)) || "video/webm";
      const ext = mimeType.includes("mp4") ? "mp4" : "webm";

      recordingDimsRef.current = {
        width,
        height,
        hasAudio: true,
        mimeType,
        ext,
      };
      setActiveExamId(examId);
      setActiveExamCode(examCode);

      await invoke("academy_video_begin", { examId, ext });
      await invoke("start_academy_exam_telemetry", { examId });

      writeChainRef.current = Promise.resolve();
      const recorder = new MediaRecorder(combinedStream, {
        mimeType,
        videoBitsPerSecond: activePreset.videoBitrateBps,
        audioBitsPerSecond: 128_000,
      });

      recorder.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) {
          const blob = ev.data;
          writeChainRef.current = writeChainRef.current.then(async () => {
            const buf = await blob.arrayBuffer();
            const bytes = Array.from(new Uint8Array(buf));
            await invoke("academy_video_append_chunk", { examId, bytes });
          });
        }
      };

      if (videoTrack) {
        videoTrack.onended = () => {
          if (mediaRecorderRef.current?.state === "recording") {
            void finishRef.current();
          }
        };
      }

      mediaStreamRef.current = displayStream;
      if (captureVideoRef.current) {
        try {
          captureVideoRef.current.srcObject = new MediaStream([videoTrack]);
          void captureVideoRef.current.play().catch(() => {});
        } catch {
          // ignore
        }
      }
      resetLiveTrackers();
      mediaRecorderRef.current = recorder;
      recordingStartMsRef.current = Date.now();
      recorder.start(2000);
      setStep("recording");

      try {
        const nextOv = await invoke<OverlayState>("set_overlay_mode", {
          enabled: true,
          clickThrough: false,
          alwaysOnTop: true,
          opacity: 0.9,
        });
        onOverlayChange?.(nextOv);
      } catch {
        // ignore
      }
    } catch (err: any) {
      await cleanupAudioAndTracks();
      setErrorMsg(err?.message || "録画の開始に失敗しました。");
    }
  };

  const executeUpload = async (args: {
    examId: string;
    fileName: string;
    mimeType: string;
    completePayloadJson: string;
  }) => {
    setStep("uploading");
    setErrorMsg(null);
    setPendingUploadArgs(args);

    try {
      await invoke("academy_upload_submission", {
        portalUrl,
        token: telemetryToken,
        examId: args.examId,
        fileName: args.fileName,
        mimeType: args.mimeType,
        completePayloadJson: args.completePayloadJson,
      });
      setPendingUploadArgs(null);
      setStep("done");
      await refreshDiagnostics();
    } catch (err: any) {
      setStep("error");
      setErrorMsg(
        err?.message ||
          "アップロードに失敗しました。録画はローカルに保存されていますので再送信できます。"
      );
    }
  };

  const handleFinishAndSubmit = async () => {
    if (!activeExamId) return;
    setStep("uploading");
    setUploadProgress(null);
    setErrorMsg(null);

    try {
      if (captureModeRef.current === "native_wgc") {
        await invoke("stop_native_academy_recording", { examId: activeExamId });
      } else {
        const rec = mediaRecorderRef.current;
        if (rec && rec.state !== "inactive") {
          await new Promise<void>((resolve) => {
            const prevOnStop = rec.onstop;
            rec.onstop = (ev) => {
              if (typeof prevOnStop === "function") prevOnStop.call(rec, ev);
              resolve();
            };
            rec.stop();
          });
        }
        await cleanupAudioAndTracks();
        await writeChainRef.current;
        await invoke("academy_video_finalize", { examId: activeExamId });
      }
      await restoreOverlay();

      const telResult = await invoke<TelemetryStopResult>("stop_academy_exam_telemetry");
      const afterEnv = await invoke<AcademyEnvironmentReport>("inspect_academy_environment");
      setEnvReport(afterEnv);

      const durationSec = Math.max(
        1,
        Math.round((Date.now() - recordingStartMsRef.current) / 1000)
      );
      const { width, height, hasAudio, mimeType, ext } = recordingDimsRef.current;
      const fileName = `${activeExamCode}_${activeExamId}.${ext}`;

      const completePayload = {
        durationSec,
        modsClean: afterEnv.modsClean,
        activeModsCount: afterEnv.activeModsCount,
        activeMods: afterEnv.activeMods,
        siiAfterHash: afterEnv.siiHash,
        siiAfterMtime: afterEnv.siiMtime,
        siiDiff: {
          completedScenariosCount: afterEnv.completedScenarios.length,
          completedScenarios: afterEnv.completedScenarios.slice(0, 40),
        },
        telemetrySampleCount: telResult.stats.sampleCount,
        movingSeconds: telResult.stats.movingSeconds,
        stationarySeconds: telResult.stats.stationarySeconds,
        maxSpeedKmh: telResult.stats.maxSpeedKmh,
        gearSwitchCount: telResult.stats.gearSwitchCount,
        reverseSeconds: telResult.stats.reverseSeconds,
        maxForwardG: telResult.stats.maxForwardG,
        maxBrakeG: telResult.stats.maxBrakeG,
        maxLateralG: telResult.stats.maxLateralG,
        impactCount: telResult.stats.impactCount,
        startTruckDamage: telResult.stats.startTruckDamage,
        endTruckDamage: telResult.stats.currentTruckDamage,
        damageDelta: telResult.stats.damageDelta,
        blinkerUsageCount: telResult.stats.blinkerUsageCount,
        hazardUsageCount: telResult.stats.hazardUsageCount,
        movingIntervals: telResult.movingIntervals,
        traceGzipBase64: telResult.traceGzipBase64,
        liveAiEvents: liveAiEventsRef.current,
        fileName,
        mimeType,
        videoHasAudio: hasAudio,
        videoWidth: width,
        videoHeight: height,
      };

      await executeUpload({
        examId: activeExamId,
        fileName,
        mimeType,
        completePayloadJson: JSON.stringify(completePayload),
      });
    } catch (err: any) {
      await cleanupAudioAndTracks();
      await restoreOverlay();
      setStep("error");
      setErrorMsg(err?.message || "試験データの終了処理に失敗しました。");
    }
  };

  finishRef.current = handleFinishAndSubmit;

  const handleAbortExam = async () => {
    if (!activeExamId) return;
    if (!window.confirm("受験を中止しますか？（15秒未満の場合は回数を消費しません）")) {
      return;
    }

    try {
      if (captureModeRef.current === "native_wgc") {
        await invoke("stop_native_academy_recording", { examId: activeExamId }).catch(() => {});
      } else {
        const rec = mediaRecorderRef.current;
        if (rec && rec.state !== "inactive") {
          rec.stop();
        }
        await cleanupAudioAndTracks();
        await writeChainRef.current;
      }
      await invoke("stop_academy_exam_telemetry").catch(() => {});
      await invoke("academy_cleanup_local_video", { examId: activeExamId }).catch(() => {});
      await restoreOverlay();

      const durationSec = Math.max(
        0,
        Math.round((Date.now() - recordingStartMsRef.current) / 1000)
      );
      await fetch(`${portalUrl}/api/desktop/academy-exam/${activeExamId}/abort`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${telemetryToken}`,
        },
        body: JSON.stringify({
          durationSec,
          reason: "ユーザーによる中止",
        }),
      });

      setActiveExamId("");
      setActiveExamCode("");
      resetLiveTrackers();
      setStep("ready");
      await refreshDiagnostics();
    } catch (err: any) {
      setErrorMsg(err?.message || "中止処理に失敗しました。");
    }
  };

  const prereqOk =
    Boolean(envReport?.prereqBooksVerifiedLocal) ||
    (portalStatus?.steamAcademy1CompletedCount ?? 0) >= 4;
  const gameRunning = Boolean(recordingProfile?.gameRunning);
  const canStart =
    Boolean(portalStatus?.eligible) &&
    (Boolean(isTestMode) || Boolean(envReport?.modsClean)) &&
    gameRunning &&
    !loadingStatus;
  const bothCleared = clearedScenarios.part1 && clearedScenarios.part2;

  const activeStepIdx = STEP_ITEMS.findIndex(
    (item) => item.id === (step === "error" ? "uploading" : step)
  );

  // Live monitor presentation
  const liveBanner = useMemo(() => {
    if (bothCleared) {
      return {
        tone: "emerald" as const,
        icon: CheckCircle2,
        text: "最終試験 (その 1・その 2) の両方でクリアを検知しました。「試験を終了して提出」を押してください。",
      };
    }
    if (!liveAiLatest) {
      return {
        tone: "muted" as const,
        icon: Sparkles,
        text: "AI リアルタイム監視を準備中...（走行開始後に自動でチェックを行います）",
      };
    }
    if (liveAiLatest.cameraViolation) {
      return {
        tone: "danger" as const,
        icon: AlertTriangle,
        text: `走行中の車外視点を検知しました (${liveAiLatest.timestampLabel})。車内または窓出し視点に戻してください。`,
      };
    }
    if (liveAiLatest.scenarioFailedDetected) {
      return {
        tone: "amber" as const,
        icon: RotateCcw,
        text: "コース内で失格になりました — ゲーム内で「リスタート」して再挑戦してください（録画はそのまま継続できます）。",
      };
    }
    if (liveAiLatest.clearScreenDetected && clearedScenarios.part1 && !clearedScenarios.part2) {
      return {
        tone: "emerald" as const,
        icon: CheckCircle2,
        text: "「最終試験 (その 1)」のクリアを検知しました。録画を止めずに「その 2」へ進んでください。",
      };
    }
    if (liveAiLatest.clearScreenDetected && clearedScenarios.part2 && !clearedScenarios.part1) {
      return {
        tone: "emerald" as const,
        icon: CheckCircle2,
        text: "「最終試験 (その 2)」のクリアを検知しました。「その 1」も完了済みなら提出できます。",
      };
    }
    if (!liveAiLatest.inAcademy) {
      return {
        tone: "amber" as const,
        icon: AlertTriangle,
        text: "ドライビングアカデミー画面を待機中です（チャプター 5 最終試験を開いてください）。",
      };
    }
    return {
      tone: "info" as const,
      icon: Sparkles,
      text: `監視中 · ${liveAiLatest.shortMessage}`,
    };
  }, [bothCleared, liveAiLatest, clearedScenarios.part1, clearedScenarios.part2]);

  const LiveBannerIcon = liveBanner.icon;

  return (
    <div className="relative flex-1 bg-[#09090b] text-zinc-100 flex flex-col min-h-0 overflow-hidden antialiased select-none">
      {/* Ambient Brand Glow */}
      <div className="absolute -top-36 -left-36 w-96 h-96 rounded-full bg-[#ff1155]/[0.07] blur-[110px] pointer-events-none" />
      <video ref={captureVideoRef} muted playsInline className="hidden" />

      {/* Top Glass Shell Header */}
      <header className="relative z-10 flex items-center justify-between gap-3 px-4 py-2.5 bg-[#121217]/90 backdrop-blur-xl border-b border-white/[0.08] shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          {!isTraineeOnly && (
            <button
              type="button"
              disabled={step === "recording" || step === "uploading"}
              onClick={onBack}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.08] disabled:opacity-40 text-xs font-semibold text-zinc-200 transition"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>戻る</span>
            </button>
          )}
          <div className="w-7 h-7 rounded-xl bg-[#ff1155]/15 border border-[#ff1155]/35 flex items-center justify-center shrink-0">
            <GraduationCap className="w-4 h-4 text-[#ff1155]" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h1 className="text-xs sm:text-sm font-bold text-white tracking-tight truncate">
                技能試験（ドライビングアカデミー）
              </h1>
              {isTestMode && (
                <span className="px-1.5 py-0.5 rounded-md bg-purple-500/20 border border-purple-500/35 text-purple-300 text-[10px] font-bold shrink-0">
                  TEST
                </span>
              )}
            </div>
            <div className="text-[10px] text-zinc-400 truncate">
              {driverName}
              {traineeId ? ` · #${traineeId}` : ""}
            </div>
          </div>
        </div>

        {/* 4-Step Progress Indicator */}
        <nav aria-label="試験進行状況" className="hidden md:flex items-center gap-1.5">
          {STEP_ITEMS.map((item, idx) => {
            const isCurrent = idx === activeStepIdx;
            const isCompleted = idx < activeStepIdx;
            return (
              <React.Fragment key={item.id}>
                <div
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition ${
                    isCurrent
                      ? "bg-[#ff1155]/15 border-[#ff1155]/45 text-white shadow-[0_0_14px_rgba(255,17,85,0.2)]"
                      : isCompleted
                      ? "bg-emerald-500/12 border-emerald-500/30 text-emerald-300"
                      : "bg-[#0e0e12] border-white/[0.06] text-zinc-500"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      isCurrent
                        ? "bg-[#ff1155]"
                        : isCompleted
                        ? "bg-emerald-400"
                        : "bg-zinc-600"
                    }`}
                  />
                  <span>{item.label}</span>
                </div>
                {idx < STEP_ITEMS.length - 1 && (
                  <div
                    className={`w-4 h-px ${
                      idx < activeStepIdx ? "bg-emerald-500/40" : "bg-white/[0.08]"
                    }`}
                  />
                )}
              </React.Fragment>
            );
          })}
        </nav>

        {/* Right Utility Actions */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={loadingStatus || step === "recording" || step === "uploading"}
            onClick={refreshDiagnostics}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] disabled:opacity-40 text-xs font-semibold text-zinc-200 transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingStatus ? "animate-spin" : ""}`} />
            <span>再診断</span>
          </button>

          {isTraineeOnly && onOpenDiagnostics && (
            <button
              type="button"
              disabled={step === "recording" || step === "uploading"}
              onClick={onOpenDiagnostics}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] disabled:opacity-40 text-xs font-semibold text-zinc-200 transition"
            >
              <Stethoscope className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">システム診断</span>
            </button>
          )}

          {!isTestMode && isTraineeOnly && onSwitchAccount && (
            <button
              type="button"
              disabled={step === "recording" || step === "uploading"}
              onClick={onSwitchAccount}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/[0.04] hover:bg-white/[0.1] border border-white/[0.08] disabled:opacity-40 text-[11px] font-semibold text-zinc-400 hover:text-zinc-200 transition"
              title="ポータルで別アカウントに切り替える"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">再認証</span>
            </button>
          )}

          {isTestMode && onExitTestMode && (
            <button
              type="button"
              disabled={step === "recording" || step === "uploading"}
              onClick={onExitTestMode}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-purple-500/20 hover:bg-purple-500/30 border border-purple-500/35 disabled:opacity-40 text-xs font-bold text-purple-200 transition"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>テスト終了</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Viewport */}
      <main className="relative z-10 flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-3">
        {isTestMode && (
          <div className="px-3 py-1.5 rounded-xl bg-purple-500/12 border border-purple-500/25 text-purple-200 text-[11px] flex items-center justify-between gap-2 shrink-0">
            <span className="truncate">
              <strong>Founder テストモード:</strong>{" "}
              審査動作の検証用です（本番の応募・役職・他指導員通知には反映されません）。
            </span>
          </div>
        )}

        {errorMsg && step !== "error" && (
          <div className="p-3 rounded-xl bg-red-500/12 border border-red-500/30 text-red-200 text-xs flex items-start gap-2.5 shrink-0">
            <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
            <span className="leading-relaxed">{errorMsg}</span>
          </div>
        )}

        {/* ==================== STEP 1: READY (Bento 2-Pane) ==================== */}
        {step === "ready" && (
          <div className="flex-1 flex items-center min-h-0">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5 w-full items-stretch">
              {/* Left Column: Mission Brief + Rules + Start CTA */}
              <div className="md:col-span-7 flex flex-col justify-between gap-4 rounded-2xl bg-[#18181f]/75 backdrop-blur-xl border border-white/[0.08] p-5 shadow-[0_8px_32px_rgba(0,0,0,0.35)]">
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-[#ff1155]/15 border border-[#ff1155]/35 text-[#ff3377] text-[10px] font-bold tracking-wide">
                    課題指定 · トラック運転の基本
                  </span>
                  <span className="text-[11px] text-zinc-400 font-medium">
                    1本の録画で連続受験
                  </span>
                </div>

                <div>
                  <h2 className="text-base sm:text-lg font-bold text-white tracking-tight">
                    チャプター 5「最終試験」その 1・その 2 の両方
                  </h2>
                  <p className="text-[11px] text-zinc-400 mt-1 leading-relaxed">
                    録画を止めずに「その 1」と「その 2」の両方を正式にクリアしてから提出してください。
                  </p>
                </div>

                {/* 2 Scenarios Overview */}
                <div className="grid grid-cols-2 gap-2">
                  {SCENARIO_DEFS.map((sc, index) => (
                    <div
                      key={sc.key}
                      className="rounded-xl bg-[#0e0e12] border border-white/[0.06] p-3 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-100">
                          {index === 0 ? (
                            <Route className="w-3.5 h-3.5 text-[#ff1155]" />
                          ) : (
                            <ParkingSquare className="w-3.5 h-3.5 text-[#ff1155]" />
                          )}
                          {sc.title}
                        </span>
                        <span className="text-[10px] font-mono text-zinc-400">{sc.goalsLabel}</span>
                      </div>
                      <p className="text-[11px] text-zinc-400 leading-snug">{sc.subtitle}</p>
                    </div>
                  ))}
                </div>

                {/* 3 Concise Exam Rules */}
                <div className="space-y-1.5 pt-0.5">
                  <div className="flex items-center gap-2 rounded-xl bg-[#0e0e12] border border-white/[0.06] px-3 py-2 text-[11px]">
                    <Eye className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                    <span className="text-zinc-200">
                      <strong>視点制限:</strong> 走行中は「車内視点 / 窓出し視点」のみ（完全停車中のみ全視点可）
                    </span>
                  </div>
                  <div className="flex items-center gap-2 rounded-xl bg-[#0e0e12] border border-white/[0.06] px-3 py-2 text-[11px]">
                    <RotateCcw className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span className="text-zinc-200">
                      <strong>失格時の再挑戦:</strong> 接触・コース外で失格になったら録画のまま「リスタート」可能
                    </span>
                  </div>
                  <div className="flex items-center gap-2 rounded-xl bg-[#0e0e12] border border-white/[0.06] px-3 py-2 text-[11px]">
                    <Volume2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    <span className="text-zinc-200">
                      <strong>プライバシー保護:</strong> ETS2 のゲーム音のみ収録（<MicOff className="inline w-3 h-3 mx-0.5 text-zinc-400" />マイク / <MonitorOff className="inline w-3 h-3 mx-0.5 text-zinc-400" />他アプリ音声なし・7日後自動削除）
                    </span>
                  </div>
                </div>
              </div>

              <div className="space-y-2 pt-1">
                {nativeFallbackNotice && (
                  <div className="p-2.5 rounded-xl bg-amber-500/12 border border-amber-500/30 text-[11px] text-amber-200 leading-relaxed">
                    {nativeFallbackNotice}
                  </div>
                )}

                <button
                  type="button"
                  disabled={!canStart}
                  onClick={handleStartExam}
                  className="w-full py-3 px-4 rounded-xl bg-gradient-to-r from-[#ff1155] to-[#ff3377] hover:brightness-110 active:scale-[0.99] disabled:opacity-40 disabled:pointer-events-none text-white font-bold text-sm flex items-center justify-center gap-2 shadow-[0_4px_20px_rgba(255,17,85,0.32)] transition"
                >
                  <Video className="w-4 h-4" />
                  <span>
                    {windowProbe?.nativeSupported && windowProbe.found
                      ? "ETS2 を自動捕捉して技能試験を開始"
                      : "ETS2 画面を選択して技能試験を開始"}
                  </span>
                </button>
              </div>
            </div>

            {/* Right Column: Diagnostics + Quality + Recent History */}
            <div className="md:col-span-5 flex flex-col gap-3">
              {/* Pre-flight Check Bento Card */}
              <div className="rounded-2xl bg-[#18181f]/75 backdrop-blur-xl border border-white/[0.08] p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs font-bold text-zinc-200">
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldCheck className="w-3.5 h-3.5 text-[#ff1155]" />
                    事前チェック
                  </span>
                  {windowProbe?.hdrEnabled && (
                    <span className="px-1.5 py-0.5 rounded-md bg-sky-500/15 border border-sky-500/25 text-sky-300 text-[10px] font-semibold">
                      HDR補正 ON
                    </span>
                  )}
                </div>

                <div className="space-y-1.5 text-[11px]">
                  {/* Eligibility */}
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-[#0e0e12] border border-white/[0.05]">
                    <span className="text-zinc-400">学科 / 回数</span>
                    <span className="inline-flex items-center gap-1 font-semibold">
                      {portalStatus?.eligible ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                      )}
                      <span className="font-mono tabular-nums text-zinc-100">
                        {!portalStatus
                          ? "確認中..."
                          : isTestMode
                          ? "テスト権限 (制限なし)"
                          : !portalStatus.isWrittenPassed
                          ? "学科未合格"
                          : portalStatus.unlimitedAttempts || portalStatus.totalLimit === null
                          ? `合格済 · 上限なし (累計${portalStatus.totalAttempts}回)`
                          : `本日 ${portalStatus.todayAttempts}/${portalStatus.dailyLimit} ・ 残${portalStatus.remainingAttempts}`}
                      </span>
                    </span>
                  </div>

                  {/* Mods */}
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-[#0e0e12] border border-white/[0.05]">
                    <span className="text-zinc-400">MOD 検査</span>
                    <span className="inline-flex items-center gap-1 font-semibold">
                      {envReport?.modsClean ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <XCircle
                          className={`w-3.5 h-3.5 shrink-0 ${
                            isTestMode ? "text-amber-400" : "text-red-400"
                          }`}
                        />
                      )}
                      <span className="text-zinc-100">
                        {!envReport
                          ? "検査中..."
                          : !envReport.gameLogFound
                          ? "ログ未検出"
                          : envReport.modsClean
                          ? "MOD なし (正常)"
                          : `${envReport.activeModsCount}件検出`}
                      </span>
                    </span>
                  </div>

                  {/* Prerequisites */}
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-[#0e0e12] border border-white/[0.05]">
                    <span className="text-zinc-400">基本 1〜4</span>
                    <span className="inline-flex items-center gap-1 font-semibold">
                      {prereqOk ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <ShieldAlert className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      )}
                      <span className="text-zinc-100">
                        {prereqOk ? "完了確認済" : "未確認 (要事前完了)"}
                      </span>
                    </span>
                  </div>

                  {/* Game & Capture */}
                  <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-[#0e0e12] border border-white/[0.05]">
                    <span className="text-zinc-400">ETS2 捕捉</span>
                    <span className="inline-flex items-center gap-1 font-semibold truncate">
                      {gameRunning ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                      ) : (
                        <XCircle className="w-3.5 h-3.5 text-red-400 shrink-0" />
                      )}
                      <span className="text-zinc-100 truncate">
                        {gameRunning
                          ? windowProbe?.found
                            ? `自動捕捉可 (${windowProbe.width}×${windowProbe.height})`
                            : isGameConnected
                            ? "接続済 (手動選択)"
                            : "起動済 (再診断推奨)"
                          : "ETS2 未起動"}
                      </span>
                    </span>
                  </div>
                </div>

                {portalStatus?.ineligibleReason && (
                  <div className="text-[11px] text-red-300 bg-red-500/10 border border-red-500/25 rounded-lg px-2.5 py-1.5">
                    {portalStatus.ineligibleReason}
                  </div>
                )}
              </div>

              {/* Quality Selector Card */}
              {recordingProfile && (
                <div className="rounded-2xl bg-[#18181f]/75 backdrop-blur-xl border border-white/[0.08] p-3.5 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-200">
                      <Cpu className="w-3.5 h-3.5 text-sky-400" />
                      録画品質
                    </span>
                    <span className="text-[10px] font-mono tabular-nums text-zinc-500">
                      {recordingProfile.cpuThreads}T / {recordingProfile.totalMemoryGb}GB
                    </span>
                  </div>

                  <div className="grid grid-cols-3 gap-1.5">
                    {recordingProfile.presets.map((p) => {
                      const isRec = p.id === recordingProfile.recommendedPresetId;
                      const isSel = p.id === selectedPresetId;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => setSelectedPresetId(p.id)}
                          className={`px-2 py-2 rounded-xl border text-left transition ${
                            isSel
                              ? "border-[#ff1155]/60 bg-[#ff1155]/12 text-white shadow-[0_0_16px_rgba(255,17,85,0.16)]"
                              : "border-white/[0.06] bg-[#0e0e12] text-zinc-400 hover:text-zinc-200 hover:border-white/[0.14]"
                          }`}
                        >
                          <div className="font-bold text-[11px] flex items-center justify-between gap-1">
                            <span>{p.width === 1280 ? "720p30" : `1080p${p.fps}`}</span>
                            {isRec && (
                              <span className="text-[9px] px-1 rounded bg-sky-500/20 text-sky-300 font-semibold">
                                推奨
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Compact Recent History */}
              {portalStatus && portalStatus.submissions.length > 0 && (
                <div className="rounded-2xl bg-[#18181f]/75 backdrop-blur-xl border border-white/[0.08] p-3.5 space-y-2">
                  <div className="text-xs font-bold text-zinc-200 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-zinc-400" />
                    直近の提出
                  </div>
                  <div className="space-y-1.5">
                    {portalStatus.submissions.slice(0, 2).map((s) => (
                      <div
                        key={s.id}
                        className="px-2.5 py-2 rounded-xl bg-[#0e0e12] border border-white/[0.05] flex items-center justify-between gap-2 text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-bold text-zinc-200">
                              {s.examCode}
                            </span>
                            <span className="text-zinc-500">· {s.attemptNumber}回目</span>
                          </div>
                          {s.instructorComment && (
                            <p className="text-[10px] text-zinc-400 truncate mt-0.5">
                              {s.instructorComment}
                            </p>
                          )}
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded-full font-semibold text-[10px] shrink-0 ${
                            s.status === "passed"
                              ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/25"
                              : s.status === "failed"
                              ? "bg-red-500/15 text-red-300 border border-red-500/25"
                              : "bg-amber-500/15 text-amber-300 border border-amber-500/25"
                          }`}
                        >
                          {s.statusLabel}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
            </div>
          </div>
        )}

        {/* ==================== STEP 2: RECORDING (Obsidian Cockpit) ==================== */}
        {step === "recording" && (
          <div className="rounded-2xl bg-[#18181f]/80 backdrop-blur-xl border border-white/[0.1] p-4 sm:p-5 shadow-[0_12px_40px_rgba(0,0,0,0.45)] flex flex-col justify-between gap-4 flex-1">
            {/* Top Recording Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/[0.08]">
              <div className="flex items-center gap-2.5">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#ff1155] text-white text-xs font-bold shadow-[0_0_16px_rgba(255,17,85,0.45)]">
                  <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
                  REC
                </span>
                <span className="font-mono font-bold text-sm text-white">{activeExamCode}</span>
                <span className="px-2 py-0.5 rounded-lg bg-[#0e0e12] border border-white/[0.06] text-[11px] font-mono text-zinc-300">
                  {recordingDimsRef.current.width}×{recordingDimsRef.current.height} ·{" "}
                  {activePreset.fps}fps
                </span>
              </div>

              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-300 bg-emerald-500/12 border border-emerald-500/25 px-2.5 py-1 rounded-lg">
                  <Volume2 className="w-3.5 h-3.5" />
                  ゲーム音声のみ収録
                </span>
                <div className="font-mono tabular-nums text-xl sm:text-2xl font-bold text-white tracking-tight">
                  {formatClock(liveStats?.elapsedSec ?? 0)}
                </div>
              </div>
            </div>

            {/* Dual-Scenario Exclusive Progress */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {SCENARIO_DEFS.map((sc) => {
                const isCleared = clearedScenarios[sc.key];
                const isCurrent = !isCleared && activeScenario === sc.key;
                return (
                  <div
                    key={sc.key}
                    className={`rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-2 transition ${
                      isCleared
                        ? "bg-emerald-500/12 border-emerald-500/35"
                        : isCurrent
                        ? "bg-[#ff1155]/12 border-[#ff1155]/45 shadow-[0_0_18px_rgba(255,17,85,0.16)]"
                        : "bg-[#0e0e12] border-white/[0.06]"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="text-xs font-bold text-white">{sc.title}</div>
                      <div className="text-[10px] text-zinc-400 truncate">{sc.subtitle}</div>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-[11px] font-bold shrink-0 ${
                        isCleared
                          ? "bg-emerald-500/20 text-emerald-300"
                          : isCurrent
                          ? "bg-[#ff1155]/20 text-[#ff3377]"
                          : "bg-white/[0.04] text-zinc-500"
                      }`}
                    >
                      {isCleared ? (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          クリア検知
                        </>
                      ) : isCurrent ? (
                        <>
                          <span className="w-1.5 h-1.5 rounded-full bg-[#ff1155] animate-pulse" />
                          走行中
                        </>
                      ) : (
                        "待機中"
                      )}
                    </span>
                  </div>
                );
              })}
            </div>

            {/* 4 Telemetry Gauges */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="rounded-xl bg-[#0e0e12] border border-white/[0.06] p-3 text-center">
                <div className="text-[10px] text-zinc-400 flex items-center justify-center gap-1">
                  <Gauge className="w-3 h-3" /> 速度
                </div>
                <div className="font-mono tabular-nums text-xl font-bold text-white mt-0.5">
                  {Math.abs(telemetry.speed).toFixed(1)}
                  <span className="text-[10px] font-normal text-zinc-500 ml-1">km/h</span>
                </div>
              </div>

              <div className="rounded-xl bg-[#0e0e12] border border-white/[0.06] p-3 text-center">
                <div className="text-[10px] text-zinc-400 flex items-center justify-center gap-1">
                  <Eye className="w-3 h-3" /> 視点ルール
                </div>
                <div
                  className={`text-sm font-bold mt-1.5 ${
                    liveStats?.isMovingNow ? "text-sky-400" : "text-emerald-400"
                  }`}
                >
                  {liveStats?.isMovingNow ? "車内 / 窓出しのみ" : "全視点可 (停車中)"}
                </div>
              </div>

              <div className="rounded-xl bg-[#0e0e12] border border-white/[0.06] p-3 text-center">
                <div className="text-[10px] text-zinc-400 flex items-center justify-center gap-1">
                  <RotateCcw className="w-3 h-3" /> 切り返し
                </div>
                <div className="font-mono tabular-nums text-xl font-bold text-white mt-0.5">
                  {liveStats?.gearSwitchCount ?? 0}
                  <span className="text-[10px] font-normal text-zinc-500 ml-1">回</span>
                </div>
              </div>

              <div className="rounded-xl bg-[#0e0e12] border border-white/[0.06] p-3 text-center">
                <div className="text-[10px] text-zinc-400 flex items-center justify-center gap-1">
                  <ShieldAlert className="w-3 h-3" /> 視点警告
                </div>
                <div
                  className={`font-mono tabular-nums text-xl font-bold mt-0.5 ${
                    liveAiViolationCount > 0 ? "text-red-400" : "text-emerald-400"
                  }`}
                >
                  {liveAiViolationCount}
                  <span className="text-[10px] font-normal text-zinc-500 ml-1">件</span>
                </div>
              </div>
            </div>

            {/* Live AI Status Banner */}
            <div
              className={`rounded-xl border px-3.5 py-2.5 flex items-center justify-between gap-3 text-xs ${
                liveBanner.tone === "danger"
                  ? "bg-red-500/15 border-red-500/40 text-red-100"
                  : liveBanner.tone === "amber"
                  ? "bg-amber-500/12 border-amber-500/35 text-amber-100"
                  : liveBanner.tone === "emerald"
                  ? "bg-emerald-500/12 border-emerald-500/35 text-emerald-100"
                  : "bg-[#0e0e12] border-white/[0.08] text-zinc-200"
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <LiveBannerIcon
                  className={`w-4 h-4 shrink-0 ${
                    liveBanner.tone === "danger"
                      ? "text-red-400"
                      : liveBanner.tone === "amber"
                      ? "text-amber-400"
                      : liveBanner.tone === "emerald"
                      ? "text-emerald-400"
                      : liveBanner.tone === "info"
                      ? "text-purple-400"
                      : "text-zinc-400"
                  }`}
                />
                <span className="font-medium leading-snug">{liveBanner.text}</span>
              </div>
            </div>

            {/* Recording Controls Footer */}
            <div className="flex items-center justify-between gap-3 pt-1">
              <button
                type="button"
                onClick={handleAbortExam}
                className="px-4 py-2.5 rounded-xl bg-white/[0.05] hover:bg-red-500/15 border border-white/[0.1] hover:border-red-500/35 text-zinc-300 hover:text-red-300 text-xs font-semibold transition"
              >
                試験を中止
              </button>

              <button
                type="button"
                onClick={handleFinishAndSubmit}
                className={`flex-1 max-w-md py-3 px-5 rounded-xl font-bold text-sm flex items-center justify-center gap-2 transition active:scale-[0.99] ${
                  bothCleared
                    ? "bg-emerald-500 hover:bg-emerald-400 text-zinc-950 shadow-[0_4px_20px_rgba(16,185,129,0.35)]"
                    : "bg-gradient-to-r from-[#ff1155] to-[#ff3377] hover:brightness-110 text-white shadow-[0_4px_20px_rgba(255,17,85,0.32)]"
                }`}
              >
                <Square className="w-4 h-4 fill-current" />
                <span>試験を終了して提出</span>
              </button>
            </div>
          </div>
        )}

        {/* ==================== STEP 3: UPLOADING (Centered Bento) ==================== */}
        {step === "uploading" && (
          <div className="flex-1 flex items-center justify-center">
            <div className="w-full max-w-md rounded-2xl bg-[#18181f]/80 backdrop-blur-xl border border-white/[0.08] p-6 shadow-[0_12px_40px_rgba(0,0,0,0.45)] space-y-5 text-center">
              <div className="mx-auto w-14 h-14 rounded-2xl bg-[#ff1155]/15 border border-[#ff1155]/35 flex items-center justify-center shadow-[0_0_24px_rgba(255,17,85,0.25)]">
                <UploadCloud className="w-7 h-7 text-[#ff1155] animate-bounce" />
              </div>

              <div className="space-y-1">
                <h2 className="text-base font-bold text-white">
                  試験データを提出しています
                </h2>
                <p className="text-xs text-zinc-400">
                  録画映像と走行データをサーバーへ安全に送信中です。
                </p>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                  <span className="text-zinc-400">
                    {uploadProgress
                      ? `${formatMb(uploadProgress.uploadedBytes)} / ${formatMb(
                          uploadProgress.totalBytes
                        )}`
                      : "データを準備しています..."}
                  </span>
                  <span className="font-bold text-white text-sm">
                    {uploadProgress ? `${uploadProgress.percent.toFixed(1)}%` : "--%"}
                  </span>
                </div>

                <div className="h-2.5 rounded-full bg-[#0e0e12] border border-white/[0.06] overflow-hidden">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#ff1155] to-[#ff3377] transition-all duration-300"
                    style={{ width: `${Math.max(4, uploadProgress?.percent ?? 8)}%` }}
                  />
                </div>

                {uploadProgress && uploadProgress.phase === "uploading_video" && (uploadProgress.speedBytesPerSec ?? 0) > 0 && (
                  <div className="text-[11px] font-mono tabular-nums text-zinc-400">
                    {(uploadProgress.concurrency ?? 1) > 1 ? `${uploadProgress.concurrency}並列高速送信` : "送信中"}{" "}
                    · {((uploadProgress.speedBytesPerSec ?? 0) / (1024 * 1024)).toFixed(1)} MB/s ·{" "}
                    {formatEta(uploadProgress.etaSec ?? 0)}
                  </div>
                )}
                {uploadProgress?.phase === "finalizing" && (
                  <div className="text-[11px] font-mono tabular-nums text-emerald-400">
                    サーバー側で最終統合・AI解析準備中...
                  </div>
                )}
              </div>

              <p className="text-[11px] text-zinc-500">
                送信が完了するまでアプリを閉じずにお待ちください。
              </p>
            </div>
          </div>
        )}

        {/* ==================== STEP 4: ERROR (Retry Bento) ==================== */}
        {step === "error" && (
          <div className="flex-1 flex items-center justify-center">
            <div className="w-full max-w-md rounded-2xl bg-[#18181f]/80 backdrop-blur-xl border border-amber-500/30 p-6 shadow-[0_12px_40px_rgba(0,0,0,0.45)] space-y-4 text-center">
              <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-500/15 border border-amber-500/35 flex items-center justify-center">
                <AlertTriangle className="w-6 h-6 text-amber-400" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-bold text-white">提出処理が中断されました</h2>
                <p className="text-xs text-zinc-300 leading-relaxed">
                  {errorMsg ||
                    "通信状況などにより送信に失敗しました。録画はPC内に保持されています。"}
                </p>
              </div>
              <div className="flex items-center justify-center gap-2 pt-1">
                {pendingUploadArgs ? (
                  <button
                    type="button"
                    onClick={() => executeUpload(pendingUploadArgs)}
                    className="px-5 py-2.5 rounded-xl bg-gradient-to-r from-[#ff1155] to-[#ff3377] text-white font-bold text-xs shadow-[0_4px_16px_rgba(255,17,85,0.3)] hover:brightness-110 transition"
                  >
                    再送信する
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setStep("ready")}
                    className="px-5 py-2.5 rounded-xl bg-white/[0.08] hover:bg-white/[0.14] border border-white/[0.1] text-white font-bold text-xs transition"
                  >
                    準備画面へ戻る
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ==================== STEP 5: DONE (Centered Bento) ==================== */}
        {step === "done" && (
          <div className="flex-1 flex items-center justify-center">
            <div className="w-full max-w-md rounded-2xl bg-[#18181f]/80 backdrop-blur-xl border border-emerald-500/30 p-6 shadow-[0_12px_40px_rgba(0,0,0,0.45)] space-y-4 text-center">
              <div className="mx-auto w-14 h-14 rounded-2xl bg-emerald-500/15 border border-emerald-500/35 flex items-center justify-center">
                <CheckCircle2 className="w-7 h-7 text-emerald-400" />
              </div>
              <div className="space-y-1.5">
                <h2 className="text-base font-bold text-white">
                  技能試験の提出が完了しました
                </h2>
                <p className="text-xs text-zinc-400 leading-relaxed">
                  {isTestMode
                    ? "テスト提出として登録され、AI 一次チェックを開始しました。"
                    : "AI 一次チェックの後、指導員が最終審査を行います。結果はポータルおよび Discord でお知らせします。"}
                </p>
              </div>
              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => setStep("ready")}
                  className="px-5 py-2.5 rounded-xl bg-white/[0.06] hover:bg-white/[0.12] border border-white/[0.1] text-zinc-100 font-semibold text-xs transition"
                >
                  試験トップへ戻る
                </button>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
