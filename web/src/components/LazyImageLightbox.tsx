import { lazy, Suspense, type ComponentProps } from 'react';
export type { LightboxImageItem } from './ImageLightbox';

const Preview = lazy(() => import('./ImageLightbox').then(m => ({ default: m.ImageLightbox })));

export function ImageLightbox(props: ComponentProps<typeof Preview>) {
  if (!props.src) return null;
  return <Suspense fallback={null}><Preview {...props} /></Suspense>;
}
