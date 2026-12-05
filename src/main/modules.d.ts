declare module 'ffprobe-static' {
  const ffprobe: { path: string } | string;
  export = ffprobe;
}
declare module 'ffmpeg-static' {
  const ffmpeg: string | null;
  export = ffmpeg;
}
