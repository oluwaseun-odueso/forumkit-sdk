import { useEffect, useState, type CSSProperties } from 'react';
import './avatar.css';

type AvatarProps = {
  size?: number;
  gradient: string;
  letter?: string;
  imageUrl?: string | null | undefined;
  online?: boolean;
  style?: CSSProperties;
};

const PLACEHOLDER = 'rgba(127, 127, 127, 0.2)';

/** A circular avatar: a real photo when imageUrl is set, otherwise a gradient + initial. */
export default function Avatar({ size = 22, gradient, letter, imageUrl, online, style }: AvatarProps) {
  const [imageState, setImageState] = useState<'loading' | 'loaded' | 'failed'>('loading');

  // Neutral circle until the picture has downloaded, so the letter never shows behind it.
  useEffect(() => {
    if (!imageUrl) return;
    setImageState('loading');
    const img = new Image();
    img.onload = () => setImageState('loaded');
    img.onerror = () => setImageState('failed');
    img.src = imageUrl;
    return () => { img.onload = null; img.onerror = null; };
  }, [imageUrl]);

  const hasImage = !!imageUrl && imageState !== 'failed';
  const pending = hasImage && imageState === 'loading';
  const background = pending ? PLACEHOLDER : hasImage ? `url("${imageUrl}") center/cover no-repeat` : gradient;
  return (
    <div className="fk-avatar" style={{ width: size, height: size, background, ...style }}>
      {!hasImage && letter && <span className="fk-avatar-letter" style={{ fontSize: size * 0.5 }}>{letter}</span>}
      {online && <span className="fk-avatar-online" />}
    </div>
  );
}
