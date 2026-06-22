import React from 'react';
import { Text, StyleSheet } from 'react-native';
import { Portal } from 'react-native-paper';

import { RadioButton } from '@components/RadioButton/RadioButton';
import { ThemeColors } from '@theme/types';
import { getString } from '@strings/translations';
import { useAppSettings } from '@hooks/persisted';
import { Modal } from '@components';

interface Props {
  downloadConcurrency: number;
  modalVisible: boolean;
  hideModal: () => void;
  theme: ThemeColors;
}

const DownloadConcurrencyModal: React.FC<Props> = ({
  theme,
  downloadConcurrency,
  hideModal,
  modalVisible,
}) => {
  const { setAppSettings } = useAppSettings();
  return (
    <Portal>
      <Modal visible={modalVisible} onDismiss={hideModal}>
        <Text style={[styles.modalHeader, { color: theme.onSurface }]}>
          {getString('advancedSettingsScreen.downloadConcurrency')}
        </Text>
        {[1, 2, 3, 4, 5, 6, 7, 8].map(concurrency => (
          <RadioButton
            key={concurrency}
            status={downloadConcurrency === concurrency}
            onPress={() => setAppSettings({ downloadConcurrency: concurrency })}
            label={concurrency.toString()}
            theme={theme}
          />
        ))}
      </Modal>
    </Portal>
  );
};

export default DownloadConcurrencyModal;

const styles = StyleSheet.create({
  modalHeader: {
    fontSize: 24,
    marginBottom: 10,
    paddingHorizontal: 24,
  },
});
