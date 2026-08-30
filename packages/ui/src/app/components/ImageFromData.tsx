import React from 'react';

type ImageFromDataProps = React.DetailedHTMLProps<React.ImgHTMLAttributes<HTMLImageElement>, HTMLImageElement> & {
    data: string | null | undefined;
    /** Meaningful text, or an empty string when the image is purely decorative. */
    alt: string;
};
// Render nothing when there's no data — a src of "data:...,undefined" fires a broken-image request.
// Destructuring also keeps the non-standard `data` prop off the DOM element.
export const ImageFromData = ({ data, alt, ...imgProps }: ImageFromDataProps) =>
    data ? <img {...imgProps} src={`data:image/jpeg;base64,${data}`} alt={alt} /> : null;
