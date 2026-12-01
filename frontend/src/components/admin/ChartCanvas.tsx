'use client';

// The Chart.js part of ChartCard, in its own module so admin pages load
// chart.js (and react-chartjs-2) lazily via next/dynamic in charts.tsx
// instead of in their first-load JavaScript.

import {
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Filler,
  LinearScale,
  LineElement,
  PointElement,
  Tooltip,
} from 'chart.js';
import { Bar, Line } from 'react-chartjs-2';

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, BarElement, Filler, Tooltip);

export default function ChartCanvas({ kind, data, options }: { kind: 'line' | 'bar'; data: any; options: any }) {
  return kind === 'line' ? <Line data={data} options={options} /> : <Bar data={data} options={options} />;
}
