import { useMemo } from 'react';
import { encode } from 'uqr';

interface QrCodeSvgProps {
  value: string;
  size?: number;
  className?: string;
}

export function QrCodeSvg({ value, size = 168, className = '' }: QrCodeSvgProps) {
  const { matrixSize, pathData } = useMemo(() => {
    const qr = encode(value, { ecc: 'M', border: 2 });
    const parts: string[] = [];
    for (let y = 0; y < qr.size; y += 1) {
      const row = qr.data[y];
      for (let x = 0; x < qr.size; x += 1) {
        if (row[x]) {
          parts.push(`M${x} ${y}h1v1h-1z`);
        }
      }
    }
    return {
      matrixSize: qr.size,
      pathData: parts.join(''),
    };
  }, [value]);

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox={`0 0 ${matrixSize} ${matrixSize}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="配对同步二维码"
      className={className}
    >
      <rect width={matrixSize} height={matrixSize} fill="#ffffff" />
      <path d={pathData} fill="#0f172a" />
    </svg>
  );
}
