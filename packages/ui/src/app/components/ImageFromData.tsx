import React from 'react';

type propTypes = React.DetailedHTMLProps<React.ImgHTMLAttributes<HTMLImageElement>, HTMLImageElement>;
// Render nothing when there's no data — a src of "data:...,undefined" fires a broken-image request.
// Destructuring also keeps the non-standard `data` prop off the DOM element.
export const ImageFromData = ({ data, ...imgProps }: { data: any } & propTypes) =>
    data ? <img src={`data:image/jpeg;base64,${data}`} {...imgProps} /> : null;