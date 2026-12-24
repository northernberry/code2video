import React from 'react';
import {Composition, registerRoot} from 'remotion';
import {Intro,format} from './intro.jsx';
registerRoot(()=> <Composition id="Intro" component={Intro} {...format} defaultProps={{variant:'clean'}}/>);
